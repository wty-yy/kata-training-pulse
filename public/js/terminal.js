// ============================================================================
// Embedded Live agy Web Terminal (xterm.js + FitAddon + RFC 6455 WebSocket)
// Upgraded to match Kata Agent Monitor's terminal visuals & mobile ergonomics:
// - EAW-safe mono-before-CJK typography & Dark/Light terminal themes
// - Toggle-only in-place touch text selection ("选字") with teardrop handles
//   and PTY output buffering while selecting
// - Floating scroll-to-bottom tracking + unseen output indicator
// - Sticky Ctrl/Alt/Shift modifiers, special key encoding, WeChat composer paste
// - Kitty copy-on-select (unwrapping line.isWrapped), Ctrl+C/V text & image paste
// - Client-side Canvas JPEG compression (<= 2.5 MiB) -> pasteAssistantTerminalImage
// - Capture-phase single-finger touch scroll + 2-finger pinch zoom + WS liveness
// ============================================================================

import {
  DIRECT_IMAGE_MAX_BYTES,
  MAX_UPLOAD_IMAGE_BYTES,
  TERMINAL_FONT_FAMILY,
  applyModifiersToData,
  clampTerminalFontSize,
  clearTerminalModifiers,
  clientPointToTerminalCell,
  computeSelectionHandleGeometry,
  computeXtermSelectionRange,
  encodeMouseWheelSequence,
  encodeSpecialKey,
  extractUnwrappedSelectionText,
  findLogicalLineBounds,
  findWordBoundsInBufferLine,
  formatBracketedPastePayload,
  getDefaultTerminalFontSize,
  getTerminalTheme,
  hasActiveModifiers,
  isLikelyImageFile,
  normalizeNativeImageMime,
  sanitizePasteText,
  shouldUseAtomicPaste,
  snapColToCharEnd,
  snapColToCharStart,
  toggleTerminalModifier,
} from './terminal_helpers.js';
import { copyToClipboard, pasteAssistantTerminalImage } from './api.js';
import { t } from './i18n.js';

const DESKTOP_FONT_STORAGE_KEY = 'training_pulse_term_font_desktop_v1';
const MOBILE_FONT_STORAGE_KEY = 'training_pulse_term_font_mobile_v1';
const TERM_THEME_STORAGE_KEY = 'training_pulse_term_theme_v1';

const RECONNECT_DELAYS_MS = [800, 1600, 3000, 5000];
const HEARTBEAT_INTERVAL_MS = 15000;
const HEARTBEAT_TIMEOUT_MS = 4500;
const TOUCH_LOCK_THRESHOLD_PX = 8;
const TOUCH_REMOTE_STEP_PX = 18;
const REMOTE_WHEEL_COALESCE_MS = 32;
const MAX_BUFFERED_PTY_BYTES = 512 * 1024;
const MAX_CANVAS_EDGE = 8192;

export function isMobileTerminalEnv() {
  if (typeof window === 'undefined') return false;
  if (window.innerWidth <= 640) return true;
  return Boolean(window.matchMedia?.('(pointer: coarse)')?.matches);
}

function isLoopbackHost() {
  if (typeof window === 'undefined') return false;
  const h = (window.location.hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function getFontStorageKey(isMobile) {
  return isMobile ? MOBILE_FONT_STORAGE_KEY : DESKTOP_FONT_STORAGE_KEY;
}

export function readStoredTerminalFontSize(isMobile = isMobileTerminalEnv()) {
  const fallback = getDefaultTerminalFontSize(isMobile);
  try {
    const raw = localStorage.getItem(getFontStorageKey(isMobile));
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        return clampTerminalFontSize(parsed, fallback);
      }
    }
  } catch {
    /* ignore storage errors */
  }
  return fallback;
}

export function readStoredTerminalTheme() {
  try {
    const raw = localStorage.getItem(TERM_THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark') return raw;
  } catch {
    /* ignore storage errors */
  }
  return 'dark';
}

function restoreTextareaAfterInsert(ta, inserted, prevSnapshot = null) {
  if (!ta) return;
  if (typeof prevSnapshot === 'string') {
    ta.value = prevSnapshot;
    return;
  }
  if (!inserted) return;
  const val = ta.value;
  if (!val) return;
  if (val.endsWith(inserted)) {
    ta.value = val.slice(0, -inserted.length);
    return;
  }
  const idx = val.lastIndexOf(inserted);
  if (idx !== -1) {
    ta.value = val.slice(0, idx) + val.slice(idx + inserted.length);
  }
}

function extractClipboardImageFile(dt) {
  if (!dt) return null;
  if (dt.items) {
    for (let i = 0; i < dt.items.length; i += 1) {
      const item = dt.items[i];
      if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) return file;
      }
    }
  }
  if (dt.files) {
    for (let i = 0; i < dt.files.length; i += 1) {
      const file = dt.files[i];
      if (file && isLikelyImageFile(file)) return file;
    }
  }
  return null;
}

function readBlobAsBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('IMAGE_READ_FAILED'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(blob);
  });
}

function canvasToBlob(canvas, mimeType, quality) {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), mimeType, quality);
    } catch {
      resolve(null);
    }
  });
}

function loadImageElement(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('UNSUPPORTED_IMAGE_FORMAT'));
    };
    img.src = url;
  });
}

async function prepareImageForPaste(file, targetMaxBytes = DIRECT_IMAGE_MAX_BYTES) {
  const nativeMime = normalizeNativeImageMime(file?.type || '');
  const needsTranscode = nativeMime === null;

  if (
    !needsTranscode &&
    (file.size <= targetMaxBytes || nativeMime === 'image/gif' || typeof document === 'undefined')
  ) {
    return { blob: file, mimeType: nativeMime, compressed: false };
  }

  if (typeof document === 'undefined') {
    if (nativeMime) return { blob: file, mimeType: nativeMime, compressed: false };
    throw new Error('UNSUPPORTED_IMAGE_FORMAT');
  }

  let source = null;
  let origWidth = 0;
  let origHeight = 0;

  try {
    if (typeof createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(file);
        source = bmp;
        origWidth = bmp.width;
        origHeight = bmp.height;
      } catch {
        const img = await loadImageElement(file);
        source = img;
        origWidth = img.naturalWidth || img.width;
        origHeight = img.naturalHeight || img.height;
      }
    } else {
      const img = await loadImageElement(file);
      source = img;
      origWidth = img.naturalWidth || img.width;
      origHeight = img.naturalHeight || img.height;
    }
  } catch {
    if (!needsTranscode && nativeMime) {
      return { blob: file, mimeType: nativeMime, compressed: false };
    }
    throw new Error('UNSUPPORTED_IMAGE_FORMAT');
  }

  if (origWidth <= 0 || origHeight <= 0) {
    if (source && typeof source.close === 'function') source.close();
    if (!needsTranscode && nativeMime) {
      return { blob: file, mimeType: nativeMime, compressed: false };
    }
    throw new Error('UNSUPPORTED_IMAGE_FORMAT');
  }

  const attempts = [
    { maxEdge: MAX_CANVAS_EDGE, quality: 0.9 },
    { maxEdge: MAX_CANVAS_EDGE, quality: 0.8 },
    { maxEdge: 4096, quality: 0.85 },
    { maxEdge: 3072, quality: 0.82 },
    { maxEdge: 2048, quality: 0.78 },
  ];

  let bestBlob = null;
  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      if (!needsTranscode && nativeMime) {
        return { blob: file, mimeType: nativeMime, compressed: false };
      }
      throw new Error('UNSUPPORTED_IMAGE_FORMAT');
    }

    let lastW = 0;
    let lastH = 0;
    for (const step of attempts) {
      const longest = Math.max(origWidth, origHeight);
      const scale = longest > step.maxEdge ? step.maxEdge / longest : 1;
      const w = Math.max(1, Math.round(origWidth * scale));
      const h = Math.max(1, Math.round(origHeight * scale));

      if (w !== lastW || h !== lastH) {
        canvas.width = w;
        canvas.height = h;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(source, 0, 0, w, h);
        lastW = w;
        lastH = h;
      }

      const encoded = await canvasToBlob(canvas, 'image/jpeg', step.quality);
      if (!encoded || encoded.size === 0) continue;
      if (!bestBlob || encoded.size < bestBlob.size) {
        bestBlob = encoded;
      }
      if (encoded.size <= targetMaxBytes) {
        return { blob: encoded, mimeType: 'image/jpeg', compressed: true };
      }
    }
  } finally {
    if (source && typeof source.close === 'function') {
      source.close();
    }
  }

  if (bestBlob && (needsTranscode || bestBlob.size < file.size)) {
    return { blob: bestBlob, mimeType: 'image/jpeg', compressed: true };
  }
  if (!needsTranscode && nativeMime) {
    return { blob: file, mimeType: nativeMime, compressed: false };
  }
  throw new Error('UNSUPPORTED_IMAGE_FORMAT');
}

async function prepareImageUploadPayload(file, targetMaxBytes = DIRECT_IMAGE_MAX_BYTES) {
  const prepared = await prepareImageForPaste(file, targetMaxBytes);
  if (prepared.blob.size > MAX_UPLOAD_IMAGE_BYTES) {
    throw new Error('IMAGE_TOO_LARGE');
  }
  const dataBase64 = await readBlobAsBase64(prepared.blob);
  if (!dataBase64) {
    throw new Error('IMAGE_READ_FAILED');
  }
  const rawName = typeof file?.name === 'string' && file.name.trim() ? file.name.trim() : '';
  const ext = prepared.mimeType === 'image/jpeg' ? 'jpg' : prepared.mimeType.split('/')[1] || 'png';
  const filename = rawName
    ? prepared.compressed
      ? rawName.replace(/\.[^.]+$/, '') + '.jpg'
      : rawName
    : `terminal-image.${ext}`;
  return {
    mimeType: prepared.mimeType,
    dataBase64,
    filename,
    compressed: prepared.compressed,
    sizeBytes: prepared.blob.size,
  };
}

async function readClipboardTextSafe() {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) return null;
  try {
    const text = await navigator.clipboard.readText();
    return text || null;
  } catch {
    return null;
  }
}

async function readClipboardImageBlobSafe() {
  if (typeof navigator === 'undefined' || typeof navigator.clipboard?.read !== 'function') {
    return null;
  }
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const imgType = item.types.find((tp) => tp.startsWith('image/'));
      if (imgType) {
        return await item.getType(imgType);
      }
    }
  } catch {
    /* ignore permission denied / non-secure origin */
  }
  return null;
}

export class SiteTerminalController {
  constructor(callbacks = {}) {
    this.callbacks = callbacks;
    this.container = null;
    this.term = null;
    this.fitAddon = null;
    this.ws = null;
    this.ro = null;
    this.fitTimer = null;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.livenessTimer = null;
    this.fontResizeTimer = null;
    this.pinchHudTimer = null;
    this.feedbackHudTimer = null;
    this.pinchHudEl = null;
    this.feedbackHudEl = null;
    this.reconnectAttempt = 0;
    this.shouldStayConnected = false;
    this.status = 'idle'; // 'idle' | 'connecting' | 'connected' | 'disconnected'
    this.lastSentCols = 0;
    this.lastSentRows = 0;
    this.pendingTextQueue = [];
    this.composerSubmitTimers = [];
    this.scrollBottomTimers = [];
    this.dataDisposable = null;
    this.binaryDisposable = null;
    this.resizeDisposable = null;
    this.scrollDisposable = null;
    this.selectionDisposable = null;
    this.cleanupFns = [];

    this.fontSize = readStoredTerminalFontSize(isMobileTerminalEnv());
    this.themeMode = readStoredTerminalTheme();
    this.modifiers = clearTerminalModifiers();
    this.uploadingImage = false;

    // In-place toggle-only touch selection state ("选字")
    this.selectMode = false;
    this.selectionEndpoints = null;
    this.handleDragState = null;
    this.pendingPtyChunks = [];
    this.pendingPtyBytes = 0;
    this.pendingRefit = false;

    // Scroll-to-bottom tracking (normal buffer + alt-screen/tmux remote scroll)
    this.isAtBottom = true;
    this.hasUnseenOutput = false;
    this.remoteScrolledUp = false;
    this.remoteScrollUpDepth = 0;
    this.cancelMomentumFn = null;

    // Desktop clipboard / touch focus guards
    this.lastTouchGestureAt = 0;
    this.lastTouchSeenAt = 0;
    this.taWasFocusedAtTouchStart = false;
    this.lastDomPasteSeq = 0;
    this.lastPlainCtrlVAt = -Infinity;
    this.pasteFallbackTimer = null;
    this.lastCopiedSelection = '';
    this.lastCopiedAt = 0;
    this.maxVpHeight = { orient: 'port', maxH: 0 };
  }

  _setStatus(nextStatus, detail = '') {
    this.status = nextStatus;
    this.callbacks.onStatus?.(nextStatus, detail);
  }

  _buildWsUrl(cols, rows) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const safeCols = Math.max(20, Math.min(400, Number(cols) || 100));
    const safeRows = Math.max(8, Math.min(200, Number(rows) || 36));
    return `${proto}//${window.location.host}/api/assistant/terminal/ws?cols=${safeCols}&rows=${safeRows}`;
  }

  _updateMaxViewportHeight() {
    if (typeof window === 'undefined') return 0;
    const curVvH = window.visualViewport?.height || window.innerHeight || 0;
    const orient = window.innerWidth > window.innerHeight ? 'land' : 'port';
    if (this.maxVpHeight.orient !== orient) {
      this.maxVpHeight = { orient, maxH: curVvH };
    } else if (curVvH > this.maxVpHeight.maxH) {
      this.maxVpHeight.maxH = curVvH;
    }
    return curVvH;
  }

  _showFontHud(size, { persistVisible = false } = {}) {
    if (!this.container) return;
    const parent = this.container.parentElement || this.container;
    if (!this.pinchHudEl || !this.pinchHudEl.isConnected) {
      const hud = document.createElement('div');
      hud.className = 'site-terminal-pinch-hud';
      hud.setAttribute('aria-live', 'polite');
      hud.hidden = true;
      parent.appendChild(hud);
      this.pinchHudEl = hud;
    }
    this.pinchHudEl.textContent = `${size}px`;
    this.pinchHudEl.hidden = false;
    clearTimeout(this.pinchHudTimer);
    this.pinchHudTimer = null;
    if (!persistVisible) {
      this.pinchHudTimer = setTimeout(() => {
        this.pinchHudTimer = null;
        if (this.pinchHudEl) this.pinchHudEl.hidden = true;
      }, 650);
    }
  }

  _showFeedbackHud(label, tone = 'ok') {
    if (!label) return;
    this.callbacks.onFeedback?.(label, tone);
    if (!this.container) return;
    const parent = this.container.parentElement || this.container;
    if (!this.feedbackHudEl || !this.feedbackHudEl.isConnected) {
      const hud = document.createElement('div');
      hud.className = 'site-terminal-feedback-hud';
      hud.setAttribute('aria-live', 'polite');
      hud.hidden = true;
      parent.appendChild(hud);
      this.feedbackHudEl = hud;
    }
    this.feedbackHudEl.textContent = label;
    this.feedbackHudEl.dataset.tone = tone;
    this.feedbackHudEl.hidden = false;
    clearTimeout(this.feedbackHudTimer);
    const isProgress = label.includes('正在') || label.endsWith('...');
    this.feedbackHudTimer = setTimeout(
      () => {
        this.feedbackHudTimer = null;
        if (this.feedbackHudEl) this.feedbackHudEl.hidden = true;
      },
      isProgress ? 30_000 : 1800,
    );
  }

  // ==========================================================================
  // Font Size & Theme
  // ==========================================================================

  getFontSize() {
    return this.fontSize;
  }

  setFontSize(nextSize, { persist = true, showHud = false, activePinch = false } = {}) {
    const mobile = isMobileTerminalEnv();
    const fallback = getDefaultTerminalFontSize(mobile);
    const resolved =
      typeof nextSize === 'function'
        ? clampTerminalFontSize(nextSize(this.fontSize), fallback)
        : clampTerminalFontSize(nextSize, fallback);

    const changed = resolved !== this.fontSize;
    this.fontSize = resolved;

    if (showHud) {
      this._showFontHud(resolved, { persistVisible: activePinch });
    }

    if (!changed) return resolved;

    if (persist) {
      try {
        localStorage.setItem(getFontStorageKey(mobile), String(resolved));
      } catch {
        /* ignore storage errors */
      }
    }

    this.callbacks.onFontSizeChange?.(resolved);

    if (this.term) {
      this.term.options.fontSize = resolved;
      if (this.selectMode) {
        this.pendingRefit = true;
        requestAnimationFrame(() => this._syncSelectionHud());
        return resolved;
      }
      try {
        this.fitAddon?.fit();
      } catch {
        /* ignore */
      }
      const { cols, rows } = this.getDimensions();
      this.callbacks.onResize?.(cols, rows);
      clearTimeout(this.fontResizeTimer);
      this.fontResizeTimer = setTimeout(() => {
        this.fontResizeTimer = null;
        const dims = this.getDimensions();
        this._sendResize(dims.cols, dims.rows);
      }, 70);
    }

    return resolved;
  }

  getThemeMode() {
    return this.themeMode;
  }

  setThemeMode(nextMode, { persist = true } = {}) {
    const resolved = nextMode === 'light' ? 'light' : 'dark';
    this.themeMode = resolved;
    if (persist) {
      try {
        localStorage.setItem(TERM_THEME_STORAGE_KEY, resolved);
      } catch {
        /* ignore storage errors */
      }
    }
    if (this.term) {
      this.term.options.theme = getTerminalTheme(resolved);
    }
    this.callbacks.onThemeChange?.(resolved);
    return resolved;
  }

  toggleThemeMode() {
    return this.setThemeMode(this.themeMode === 'dark' ? 'light' : 'dark');
  }

  // ==========================================================================
  // Sticky Modifiers, Special Keys & WeChat Composer Input
  // ==========================================================================

  getModifiers() {
    return { ...this.modifiers };
  }

  toggleModifier(mod) {
    this.modifiers = toggleTerminalModifier(this.modifiers, mod);
    this.callbacks.onModifiersChange?.(this.getModifiers());
    return this.getModifiers();
  }

  clearModifiers() {
    if (!hasActiveModifiers(this.modifiers)) return this.getModifiers();
    this.modifiers = clearTerminalModifiers();
    this.callbacks.onModifiersChange?.(this.getModifiers());
    return this.getModifiers();
  }

  sendSpecialKey(key) {
    if (this.selectMode) {
      this.exitSelectMode();
      if (key === 'esc') {
        this.clearModifiers();
        return true;
      }
    }
    const activeMods = this.modifiers;
    const appCursor = Boolean(this.term?.modes?.applicationCursorKeysMode);
    const seq = encodeSpecialKey(key, activeMods, appCursor);
    if (hasActiveModifiers(activeMods)) {
      this.clearModifiers();
    }
    if (!seq) return false;
    return this._sendInput(seq);
  }

  sendRawSequence(seq) {
    if (!seq) return false;
    return this._sendInput(seq);
  }

  /**
   * Sends WeChat-style bottom composer text via bracketed paste (`\x1b[200~...\x1b[201~`)
   * followed by `\r` after 60ms when `submit` is true (or without `\r` for "仅输入").
   * Never steals terminal focus or yanks the terminal viewport scroll position.
   */
  sendComposerText(text, submit = true) {
    if (this.selectMode) {
      this.exitSelectMode();
    }
    const raw = typeof text === 'string' ? text : '';
    if (raw.length > 0) {
      const clean = sanitizePasteText(raw).replace(/\r\n|\n/g, '\r');
      if (clean) {
        this._sendInput(`\x1b[200~${clean}\x1b[201~`);
      }
      if (submit) {
        const timerId = setTimeout(() => {
          this.composerSubmitTimers = this.composerSubmitTimers.filter((id) => id !== timerId);
          this._sendInput('\r');
        }, 60);
        this.composerSubmitTimers.push(timerId);
      }
      return true;
    }
    if (submit) {
      return this._sendInput('\r');
    }
    return false;
  }

  // ==========================================================================
  // Clipboard & Image Upload (Desktop Ctrl+C/V + Mobile [+图片] + Composer Paste)
  // ==========================================================================

  getSelectionText() {
    if (!this.term) return '';
    const fallback = this.term.getSelection() || '';
    if (!fallback) return '';
    const pos = this.term.getSelectionPosition?.();
    if (!pos) return fallback;
    return extractUnwrappedSelectionText(this.term.buffer?.active, pos, fallback);
  }

  async pasteImage(file, { source = 'clipboard', progressSuffix = '', silentSuccess = false } = {}) {
    if (!file) return { ok: false };
    const isUpload = source === 'upload';
    const oversized = file.size > DIRECT_IMAGE_MAX_BYTES;

    this._showFeedbackHud(
      oversized
        ? t(isUpload ? 'assistant.optimizingUploadImage' : 'assistant.optimizingPasteImage', {
            suffix: progressSuffix,
          })
        : t(isUpload ? 'assistant.uploadingImage' : 'assistant.pastingImage', {
            suffix: progressSuffix,
          }),
      'info',
    );

    try {
      const payload = await prepareImageUploadPayload(file, DIRECT_IMAGE_MAX_BYTES);
      const res = await pasteAssistantTerminalImage({
        mimeType: payload.mimeType,
        dataBase64: payload.dataBase64,
        filename: payload.filename,
      });
      if (!silentSuccess) {
        if (res?.mode === 'path') {
          this._showFeedbackHud(
            t(isUpload ? 'assistant.uploadedImagePath' : 'assistant.pastedImagePath'),
            'ok',
          );
        } else if (payload.compressed) {
          this._showFeedbackHud(
            t(isUpload ? 'assistant.compressedUploadImage' : 'assistant.compressedPasteImage'),
            'ok',
          );
        } else {
          this._showFeedbackHud(
            t(isUpload ? 'assistant.uploadImageDone' : 'assistant.pasteImageDone'),
            'ok',
          );
        }
      }
      return {
        ok: true,
        mode: res?.mode || 'clipboard',
        path: res?.path || '',
        compressed: payload.compressed,
      };
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'IMAGE_TOO_LARGE') {
        this._showFeedbackHud(t('assistant.imageTooLarge'), 'danger');
        return { ok: false, error: code };
      }
      if (code === 'UNSUPPORTED_IMAGE_FORMAT') {
        this._showFeedbackHud(t('assistant.imageUnsupported'), 'danger');
        return { ok: false, error: code };
      }
      if (code === 'IMAGE_READ_FAILED') {
        this._showFeedbackHud(t('assistant.imageReadFailed'), 'danger');
        return { ok: false, error: code };
      }
      if (source === 'clipboard' && isLoopbackHost() && file.size <= DIRECT_IMAGE_MAX_BYTES) {
        this._sendInput('\x16');
        if (!silentSuccess) {
          this._showFeedbackHud(t('assistant.pasteImageDone'), 'ok');
        }
        return { ok: true, mode: 'clipboard', compressed: false };
      }
      this._showFeedbackHud(
        t(isUpload ? 'assistant.imageUploadFailed' : 'assistant.imagePasteFailed'),
        'danger',
      );
      return { ok: false, error: err?.message || 'upload_failed' };
    }
  }

  async uploadImages(files) {
    if (this.uploadingImage) return { uploaded: 0, failed: 0 };
    const list = Array.from(files || []).filter((f) => f && f.size > 0 && isLikelyImageFile(f));
    if (list.length === 0) {
      this._showFeedbackHud(t('assistant.selectValidImage'), 'warn');
      return { uploaded: 0, failed: 0 };
    }

    this.uploadingImage = true;
    this.callbacks.onUploadStateChange?.(true);
    let uploaded = 0;
    let failed = 0;

    try {
      if (list.length === 1) {
        const res = await this.pasteImage(list[0], { source: 'upload' });
        return res.ok ? { uploaded: 1, failed: 0 } : { uploaded: 0, failed: 1 };
      }

      for (let i = 0; i < list.length; i += 1) {
        const res = await this.pasteImage(list[i], {
          source: 'upload',
          progressSuffix: ` (${i + 1}/${list.length})`,
          silentSuccess: true,
        });
        if (res.ok) uploaded += 1;
        else failed += 1;
        if (i < list.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, 450));
        }
      }

      if (uploaded > 0 && failed === 0) {
        this._showFeedbackHud(t('assistant.uploadedNImages', { count: uploaded }), 'ok');
      } else if (uploaded > 0 && failed > 0) {
        this._showFeedbackHud(
          t('assistant.uploadedPartialImages', {
            uploaded,
            total: list.length,
            failed,
          }),
          'warn',
        );
      } else {
        this._showFeedbackHud(t('assistant.imageUploadFailed'), 'danger');
      }
      return { uploaded, failed };
    } finally {
      this.uploadingImage = false;
      this.callbacks.onUploadStateChange?.(false);
    }
  }

  // ==========================================================================
  // Toggle-Only In-Place Touch Selection ("选字") + Teardrop Drag Handles
  // ==========================================================================

  isSelectMode() {
    return this.selectMode;
  }

  _clientPointToBufferCell(clientX, clientY) {
    if (!this.term || !this.container) return null;
    const screenEl = this.container.querySelector('.xterm-screen') || this.container;
    const rect = screenEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const cols = Math.max(1, this.term.cols || 80);
    const rows = Math.max(1, this.term.rows || 24);
    const cellW = rect.width / cols;
    const cellH = rect.height / rows;
    const col = Math.max(
      0,
      Math.min(cols - 1, Math.floor((clientX - rect.left) / Math.max(0.5, cellW))),
    );
    const viewportRow = Math.max(
      0,
      Math.min(rows - 1, Math.floor((clientY - rect.top) / Math.max(0.5, cellH))),
    );
    const buf = this.term.buffer?.active;
    if (!buf) return null;
    const row = Math.max(0, Math.min(Math.max(0, buf.length - 1), buf.viewportY + viewportRow));
    return { row, col };
  }

  _selectCellRange(anchor, focus) {
    if (!this.term) return null;
    const cols = Math.max(1, this.term.cols || 80);
    const buf = this.term.buffer?.active;
    if (!buf || buf.length <= 0) return null;
    const maxRow = Math.max(0, buf.length - 1);
    const clampRow = (r) => Math.max(0, Math.min(maxRow, Math.floor(r)));

    const raw = computeXtermSelectionRange(
      { row: clampRow(anchor.row), col: anchor.col },
      { row: clampRow(focus.row), col: focus.col },
      cols,
    );
    const startLine = buf.getLine(raw.start.row);
    const endLine = buf.getLine(raw.end.row);
    const snappedStart = {
      row: raw.start.row,
      col: snapColToCharStart(startLine, raw.start.col, cols),
    };
    const snappedEnd = {
      row: raw.end.row,
      col: snapColToCharEnd(endLine, raw.end.col, cols),
    };
    const finalRange = computeXtermSelectionRange(snappedStart, snappedEnd, cols);
    this.term.select(finalRange.startCol, finalRange.startRow, finalRange.length);
    return { start: finalRange.start, end: finalRange.end };
  }

  _selectWordAtCell(row, col) {
    if (!this.term) return null;
    const cols = Math.max(1, this.term.cols || 80);
    const buf = this.term.buffer?.active;
    if (!buf || buf.length <= 0) return null;
    const safeRow = Math.max(0, Math.min(buf.length - 1, Math.floor(row)));
    const bufLine = buf.getLine(safeRow);
    const bounds = findWordBoundsInBufferLine(bufLine, col, cols);
    if (!bounds) {
      const lineBounds = findLogicalLineBounds(buf, safeRow, cols);
      if (!lineBounds) return null;
      return this._selectCellRange(lineBounds.start, lineBounds.end);
    }
    return this._selectCellRange(
      { row: safeRow, col: bounds.startCol },
      { row: safeRow, col: bounds.endCol },
    );
  }

  _syncSelectionHud() {
    if (!this.selectMode || !this.term || !this.container) {
      this.callbacks.onSelectionHudChange?.({
        active: false,
        selectedCount: 0,
        handles: null,
      });
      return;
    }
    const selText = this.getSelectionText();
    const wrapperEl = this.container.parentElement || this.container;
    const screenEl = this.container.querySelector('.xterm-screen') || this.container;
    let handles = null;
    if (this.selectionEndpoints && selText.length > 0) {
      handles = computeSelectionHandleGeometry({
        screenRect: screenEl.getBoundingClientRect(),
        wrapRect: wrapperEl.getBoundingClientRect(),
        cols: this.term.cols,
        rows: this.term.rows,
        viewportY: this.term.buffer?.active?.viewportY ?? 0,
        endpoints: this.selectionEndpoints,
      });
    }
    this.callbacks.onSelectionHudChange?.({
      active: true,
      selectedCount: selText.length,
      handles,
    });
  }

  enterSelectMode() {
    if (this.selectMode) return;
    this.clearModifiers();
    try {
      this.term?.textarea?.blur();
    } catch {
      /* ignore */
    }
    this.selectMode = true;
    this.selectionEndpoints = null;
    this.handleDragState = null;
    this.container?.classList.add('is-selecting');
    this.callbacks.onSelectModeChange?.(true);
    this._syncSelectionHud();
    this._syncScrollState();
  }

  exitSelectMode({ refocus = false } = {}) {
    if (!this.selectMode) return;
    this.selectMode = false;
    this.selectionEndpoints = null;
    this.handleDragState = null;
    this.container?.classList.remove('is-selecting');
    this.term?.clearSelection();

    // Flush any live PTY output buffered while user was selecting text
    if (this.term && this.pendingPtyChunks.length > 0) {
      const queued = this.pendingPtyChunks.splice(0);
      this.pendingPtyBytes = 0;
      for (const chunk of queued) {
        this.term.write(chunk);
      }
    } else {
      this.pendingPtyChunks = [];
      this.pendingPtyBytes = 0;
    }

    if (this.pendingRefit) {
      this.pendingRefit = false;
      this.fit();
    }

    this.callbacks.onSelectModeChange?.(false);
    this._syncSelectionHud();
    this._syncScrollState();

    if (refocus && !isMobileTerminalEnv()) {
      this.focus();
    }
  }

  toggleSelectMode() {
    if (this.selectMode) this.exitSelectMode();
    else this.enterSelectMode();
    return this.selectMode;
  }

  async copyInPlaceSelection() {
    const text = this.getSelectionText();
    if (!text) {
      this._showFeedbackHud(t('assistant.selectFirstHint'), 'warn');
      return false;
    }
    const ok = await copyToClipboard(text);
    this._showFeedbackHud(
      ok ? t('assistant.copiedChars', { count: text.length }) : t('assistant.copyFailed'),
      ok ? 'ok' : 'danger',
    );
    if (ok) {
      this.exitSelectMode();
    }
    return ok;
  }

  selectCurrentLineInPlace() {
    if (!this.term) return false;
    const buf = this.term.buffer?.active;
    if (!buf) return false;
    const targetRow = this.selectionEndpoints?.start?.row ?? buf.baseY + buf.cursorY;
    const bounds = findLogicalLineBounds(buf, targetRow, this.term.cols);
    if (!bounds) return false;
    const endpoints = this._selectCellRange(bounds.start, bounds.end);
    if (!endpoints) return false;
    this.selectionEndpoints = endpoints;
    this._syncSelectionHud();
    return true;
  }

  dragSelectionHandle(which, clientX, clientY) {
    if (!this.term || !this.container || !this.selectionEndpoints) return;
    if (!this.handleDragState) {
      const fixedEndpoint =
        which === 'start' ? this.selectionEndpoints.end : this.selectionEndpoints.start;
      const movingEndpoint =
        which === 'start' ? this.selectionEndpoints.start : this.selectionEndpoints.end;
      const screenEl = this.container.querySelector('.xterm-screen') || this.container;
      const rect = screenEl.getBoundingClientRect();
      let offsetX = 0;
      let offsetY = -14;
      if (rect.width > 0 && rect.height > 0) {
        const cols = Math.max(1, this.term.cols || 80);
        const rows = Math.max(1, this.term.rows || 24);
        const cellW = rect.width / cols;
        const cellH = rect.height / rows;
        const vpRow = movingEndpoint.row - (this.term.buffer?.active?.viewportY ?? 0);
        const targetCenterX = rect.left + (movingEndpoint.col + 0.5) * cellW;
        const targetCenterY = rect.top + (vpRow + 0.5) * cellH;
        offsetX = Math.max(-24, Math.min(24, targetCenterX - clientX));
        offsetY = Math.max(-36, Math.min(12, targetCenterY - clientY));
      }
      this.handleDragState = { fixedEndpoint, offsetX, offsetY };
    }

    const drag = this.handleDragState;
    const cell = this._clientPointToBufferCell(clientX + drag.offsetX, clientY + drag.offsetY);
    if (!cell) return;
    this.lastTouchGestureAt = performance.now();
    const next = this._selectCellRange(drag.fixedEndpoint, cell);
    if (next) {
      this.selectionEndpoints = next;
      this._syncSelectionHud();
    }
  }

  endSelectionHandleDrag() {
    this.handleDragState = null;
    this.lastTouchGestureAt = performance.now();
  }

  // ==========================================================================
  // Scroll-to-Bottom Tracking & Recovery
  // ==========================================================================

  _syncScrollState() {
    const buf = this.term?.buffer?.active;
    const normalScrolledUp = Boolean(buf && buf.type !== 'alternate' && buf.baseY > 0 && buf.viewportY < buf.baseY);
    const nextAtBottom = !(normalScrolledUp || this.remoteScrolledUp);
    let changed = nextAtBottom !== this.isAtBottom;
    this.isAtBottom = nextAtBottom;
    if (nextAtBottom && this.hasUnseenOutput) {
      this.hasUnseenOutput = false;
      changed = true;
    }
    if (changed || this.selectMode) {
      this.callbacks.onScrollStateChange?.({
        isAtBottom: this.isAtBottom,
        hasUnseenOutput: this.hasUnseenOutput,
        selectMode: this.selectMode,
      });
    }
  }

  _noteRemoteScrollDirection(direction, steps = 1) {
    const s = Math.max(1, Math.floor(Number(steps) || 1));
    if (direction === 'up') {
      this.remoteScrolledUp = true;
      this.remoteScrollUpDepth = Math.min(240, this.remoteScrollUpDepth + s);
    } else if (direction === 'down') {
      this.remoteScrollUpDepth = Math.max(0, this.remoteScrollUpDepth - s);
      if (this.remoteScrollUpDepth === 0) {
        this.remoteScrolledUp = false;
      }
    }
    this._syncScrollState();
  }

  scrollToBottom() {
    this.cancelMomentumFn?.();
    for (const id of this.scrollBottomTimers.splice(0)) {
      clearTimeout(id);
    }
    const wasRemoteScrolled = this.remoteScrolledUp || this._shouldUseRemoteScroll();
    this.remoteScrolledUp = false;
    this.remoteScrollUpDepth = 0;
    this.hasUnseenOutput = false;
    this.isAtBottom = true;

    try {
      this.term?.scrollToBottom();
    } catch {
      /* ignore */
    }

    if (wasRemoteScrolled && this.term && this.container) {
      const screenEl = this.container.querySelector('.xterm-screen') || this.container;
      const rect = screenEl.getBoundingClientRect();
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.5;
      const mouseMode = this.term.modes?.mouseTrackingMode || 'none';
      if (mouseMode !== 'none') {
        this._emitRemoteWheel('down', 12, cx, cy, { trackState: false });
        const t1 = setTimeout(() => {
          this.scrollBottomTimers = this.scrollBottomTimers.filter((id) => id !== t1);
          this._emitRemoteWheel('down', 12, cx, cy, { trackState: false });
        }, 36);
        this.scrollBottomTimers.push(t1);
      } else if (this.term.buffer?.active?.type === 'alternate') {
        this._sendInput('\x1b[F');
        this._emitRemoteWheel('down', 12, cx, cy, { trackState: false });
      }
    }

    this.callbacks.onScrollStateChange?.({
      isAtBottom: true,
      hasUnseenOutput: false,
      selectMode: this.selectMode,
    });
  }

  // ==========================================================================
  // Internal Input / Output / Paste Interceptors
  // ==========================================================================

  _writeTermOutput(chunk) {
    if (!this.term) return;
    const size = typeof chunk === 'string' ? chunk.length : chunk?.byteLength || 0;
    if (size <= 0) return;

    if (this.selectMode) {
      if (this.pendingPtyBytes < MAX_BUFFERED_PTY_BYTES) {
        this.pendingPtyChunks.push(chunk);
        this.pendingPtyBytes += size;
      }
      return;
    }

    this.term.write(chunk);
    if (!this.isAtBottom && !this.hasUnseenOutput) {
      this.hasUnseenOutput = true;
      this.callbacks.onScrollStateChange?.({
        isAtBottom: this.isAtBottom,
        hasUnseenOutput: true,
        selectMode: this.selectMode,
      });
    }
  }

  _sendPaste(rawText) {
    if (!this.term || typeof rawText !== 'string' || !rawText) return false;
    const payload = formatBracketedPastePayload(
      rawText,
      Boolean(this.term.modes?.bracketedPasteMode),
    );
    if (!payload) return false;
    return this._sendInput(payload);
  }

  _dispatchKeyboardInput(rawData) {
    if (!rawData) return;
    if (hasActiveModifiers(this.modifiers)) {
      const applied = applyModifiersToData(rawData, this.modifiers);
      if (applied.consumed) {
        this.clearModifiers();
        this._sendInput(applied.data);
        return;
      }
    }
    if (shouldUseAtomicPaste(rawData)) {
      this._sendPaste(rawData);
    } else {
      this._sendInput(rawData);
    }
  }

  _markDomPasteHandled() {
    this.lastDomPasteSeq += 1;
    if (this.pasteFallbackTimer !== null) {
      clearTimeout(this.pasteFallbackTimer);
      this.pasteFallbackTimer = null;
    }
  }

  _scheduleClipboardReadFallback(isPlainCtrlV) {
    const seqAtKeyDown = this.lastDomPasteSeq;
    if (this.pasteFallbackTimer !== null) {
      clearTimeout(this.pasteFallbackTimer);
    }
    this.pasteFallbackTimer = setTimeout(() => {
      this.pasteFallbackTimer = null;
      if (this.lastDomPasteSeq !== seqAtKeyDown) return;
      void (async () => {
        const text = await readClipboardTextSafe();
        if (this.lastDomPasteSeq !== seqAtKeyDown) return;
        if (text) {
          this._sendPaste(text);
          return;
        }
        const imgBlob = await readClipboardImageBlobSafe();
        if (this.lastDomPasteSeq !== seqAtKeyDown) return;
        if (imgBlob) {
          void this.pasteImage(imgBlob, { source: 'clipboard' });
          return;
        }
        if (isPlainCtrlV && isLoopbackHost()) {
          this._sendInput('\x16');
        }
      })();
    }, 45);
  }

  _attachPasteAndClipboardController(hostEl, term) {
    let pendingInsertFromPastePrev = null;
    let pointerSelecting = false;
    let copyTimer = null;

    const copySelectionNow = (dedupe = false) => {
      if (!term.hasSelection()) return false;
      const sel = this.getSelectionText();
      if (!sel) return false;
      const now = performance.now();
      if (dedupe && sel === this.lastCopiedSelection && now - this.lastCopiedAt < 180) {
        return true;
      }
      this.lastCopiedSelection = sel;
      this.lastCopiedAt = now;
      void copyToClipboard(sel).then((ok) => {
        if (ok) this._showFeedbackHud(t('assistant.copied'), 'ok');
      });
      return true;
    };

    const onMouseDown = (ev) => {
      if (ev.button === 0 && !this.selectMode && performance.now() - this.lastTouchSeenAt > 900) {
        pointerSelecting = true;
      }
    };

    const onWindowMouseUp = () => {
      if (!pointerSelecting) return;
      pointerSelecting = false;
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyTimer = null;
        if (this.selectMode || performance.now() - this.lastTouchSeenAt < 900) return;
        if (term.hasSelection()) {
          const sel = this.getSelectionText();
          if (sel && sel.trim().length > 0) {
            copySelectionNow(true);
          }
          if (!isMobileTerminalEnv()) {
            this.focus();
          }
        }
      }, 15);
    };

    const onCaptureCopy = (ev) => {
      if (!term.hasSelection() || !ev.clipboardData) return;
      const sel = this.getSelectionText();
      if (!sel) return;
      ev.clipboardData.setData('text/plain', sel);
      ev.preventDefault();
      ev.stopPropagation();
      this.lastCopiedSelection = sel;
      this.lastCopiedAt = performance.now();
      this._showFeedbackHud(t('assistant.copied'), 'ok');
    };

    const onDomPaste = (ev) => {
      const text = ev.clipboardData?.getData('text/plain') ?? '';
      const imageFile = !text.trim() ? extractClipboardImageFile(ev.clipboardData) : null;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      ev.stopPropagation();
      pendingInsertFromPastePrev = null;
      this._markDomPasteHandled();

      if (imageFile) {
        void this.pasteImage(imageFile, { source: 'clipboard' });
        return;
      }
      if (text) {
        this._sendPaste(text);
        return;
      }
      if (performance.now() - this.lastPlainCtrlVAt <= 300 && isLoopbackHost()) {
        this.lastPlainCtrlVAt = -Infinity;
        this._sendInput('\x16');
      }
    };

    const onBeforeInput = (ev) => {
      const inputType = ev.inputType || '';
      if (inputType !== 'insertFromPaste' && inputType !== 'insertText') {
        return;
      }

      const ta = term.textarea;
      const text =
        ev.dataTransfer?.getData('text/plain') ||
        (typeof ev.data === 'string' ? ev.data : '');

      if (inputType === 'insertFromPaste') {
        if (text && ev.cancelable) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          ev.stopPropagation();
          pendingInsertFromPastePrev = null;
          this._sendPaste(text);
          return;
        }
        pendingInsertFromPastePrev = ta ? { value: ta.value, at: performance.now() } : null;
        return;
      }

      if (!text || ev.isComposing || !shouldUseAtomicPaste(text)) {
        return;
      }
      if (ev.cancelable) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        ev.stopPropagation();
        this._sendPaste(text);
      }
    };

    const onInput = (ev) => {
      const inputType = ev.inputType || '';
      const ta = term.textarea;

      if (inputType === 'insertFromPaste') {
        const snap =
          pendingInsertFromPastePrev && performance.now() - pendingInsertFromPastePrev.at < 200
            ? pendingInsertFromPastePrev.value
            : null;
        pendingInsertFromPastePrev = null;

        let text = typeof ev.data === 'string' && ev.data.length > 0 ? ev.data : '';
        if (!text && ta) {
          if (snap !== null && ta.value.startsWith(snap)) {
            text = ta.value.slice(snap.length);
          } else {
            text = ta.value;
          }
        }
        if (!text) return;

        restoreTextareaAfterInsert(ta, text, snap);
        ev.stopImmediatePropagation();
        ev.stopPropagation();
        this._sendPaste(text);
        return;
      }

      if (inputType === 'insertText' && !ev.isComposing) {
        const text = typeof ev.data === 'string' && ev.data.length > 0 ? ev.data : '';
        if (!text || !shouldUseAtomicPaste(text)) {
          return;
        }
        restoreTextareaAfterInsert(ta, text);
        ev.stopImmediatePropagation();
        ev.stopPropagation();
        this._sendPaste(text);
      }
    };

    hostEl.addEventListener('mousedown', onMouseDown, true);
    hostEl.addEventListener('copy', onCaptureCopy, true);
    hostEl.addEventListener('paste', onDomPaste, true);
    hostEl.addEventListener('beforeinput', onBeforeInput, true);
    hostEl.addEventListener('input', onInput, true);
    window.addEventListener('mouseup', onWindowMouseUp, true);

    return () => {
      clearTimeout(copyTimer);
      clearTimeout(this.pasteFallbackTimer);
      this.pasteFallbackTimer = null;
      hostEl.removeEventListener('mousedown', onMouseDown, true);
      hostEl.removeEventListener('copy', onCaptureCopy, true);
      hostEl.removeEventListener('paste', onDomPaste, true);
      hostEl.removeEventListener('beforeinput', onBeforeInput, true);
      hostEl.removeEventListener('input', onInput, true);
      window.removeEventListener('mouseup', onWindowMouseUp, true);
    };
  }

  _attachTouchSelectionController(hostEl, term) {
    let dragActive = false;
    let dragAnchor = null;
    let dragMoved = false;
    let startX = 0;
    let startY = 0;
    let lastTapAt = 0;
    let lastTapX = 0;
    let lastTapY = 0;

    const onTouchStart = (ev) => {
      this.lastTouchSeenAt = performance.now();
      dragActive = false;
      dragAnchor = null;
      dragMoved = false;

      if (!this.selectMode) return;
      if (ev.touches.length !== 1) return;

      const touch = ev.touches[0];
      startX = touch.clientX;
      startY = touch.clientY;
      const cell = this._clientPointToBufferCell(startX, startY);
      if (!cell) return;

      if (ev.cancelable) ev.preventDefault();
      ev.stopImmediatePropagation();

      dragActive = true;
      dragAnchor = cell;
      dragMoved = false;
      this.lastTouchGestureAt = performance.now();

      try {
        term.textarea?.blur();
      } catch {
        /* ignore */
      }

      // Tap or double-tap selects the word at the touched cell immediately (showing teardrop
      // handles), while dragging transitions cleanly to exact character-range selection.
      const now = performance.now();
      const isDoubleTap =
        now - lastTapAt < 380 && Math.hypot(startX - lastTapX, startY - lastTapY) < 28;
      lastTapAt = now;
      lastTapX = startX;
      lastTapY = startY;

      const endpoints = this._selectWordAtCell(cell.row, cell.col);
      if (endpoints) {
        if (isDoubleTap) dragAnchor = endpoints.start;
        this.selectionEndpoints = endpoints;
        this._syncSelectionHud();
      }
    };

    const onTouchMove = (ev) => {
      this.lastTouchSeenAt = performance.now();
      if (!dragActive || !dragAnchor) return;
      if (ev.touches.length !== 1) {
        dragActive = false;
        dragAnchor = null;
        return;
      }
      if (ev.cancelable) ev.preventDefault();
      ev.stopImmediatePropagation();

      const touch = ev.touches[0];
      if (!dragMoved && Math.hypot(touch.clientX - startX, touch.clientY - startY) < 4) {
        return;
      }
      dragMoved = true;
      this.lastTouchGestureAt = performance.now();
      const focusCell = this._clientPointToBufferCell(touch.clientX, touch.clientY);
      if (!focusCell) return;
      const endpoints = this._selectCellRange(dragAnchor, focusCell);
      if (endpoints) {
        this.selectionEndpoints = endpoints;
        this._syncSelectionHud();
      }
    };

    const onTouchEnd = (ev) => {
      this.lastTouchSeenAt = performance.now();
      if (!dragActive) return;
      if (ev.cancelable) ev.preventDefault();
      ev.stopImmediatePropagation();
      this.lastTouchGestureAt = performance.now();
      if (ev.touches.length === 0) {
        dragActive = false;
        dragAnchor = null;
        dragMoved = false;
      }
    };

    const onContextMenu = (ev) => {
      const now = performance.now();
      if (this.selectMode || now - this.lastTouchSeenAt < 1200) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    };

    hostEl.addEventListener('touchstart', onTouchStart, { passive: false, capture: true });
    hostEl.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
    hostEl.addEventListener('touchend', onTouchEnd, { passive: false, capture: true });
    hostEl.addEventListener('touchcancel', onTouchEnd, { passive: true, capture: true });
    hostEl.addEventListener('contextmenu', onContextMenu, { capture: true });

    return () => {
      hostEl.removeEventListener('touchstart', onTouchStart, true);
      hostEl.removeEventListener('touchmove', onTouchMove, true);
      hostEl.removeEventListener('touchend', onTouchEnd, true);
      hostEl.removeEventListener('touchcancel', onTouchEnd, true);
      hostEl.removeEventListener('contextmenu', onContextMenu, true);
    };
  }

  _attachZoomHandlers(hostEl) {
    let lastWheelZoomAt = 0;
    const onWheel = (ev) => {
      if (ev.ctrlKey || ev.metaKey) {
        ev.preventDefault();
        ev.stopPropagation();
        const now = performance.now();
        if (now - lastWheelZoomAt < 45) return;
        lastWheelZoomAt = now;
        if (ev.deltaY < 0) {
          this.setFontSize((prev) => prev + 1, { showHud: true });
        } else if (ev.deltaY > 0) {
          this.setFontSize((prev) => prev - 1, { showHud: true });
        }
        return;
      }
      // Track desktop mouse-wheel scrolling in alt-screen / tmux mouse mode for ↓ button visibility
      if (this._shouldUseRemoteScroll() && Math.abs(ev.deltaY) >= 4) {
        const dir = ev.deltaY < 0 ? 'up' : 'down';
        const steps = Math.max(1, Math.min(5, Math.round(Math.abs(ev.deltaY) / 40)));
        this._noteRemoteScrollDirection(dir, steps);
      }
    };

    let pinching = false;
    let startDistance = 0;
    let startFontSize = this.fontSize;
    let lastAppliedFontSize = this.fontSize;
    let lastEmitAt = 0;

    const getTouchDistance = (touches) => {
      if (touches.length < 2) return 0;
      return Math.hypot(
        touches[0].clientX - touches[1].clientX,
        touches[0].clientY - touches[1].clientY,
      );
    };

    const onPinchStart = (ev) => {
      if (ev.touches.length === 2) {
        const dist = getTouchDistance(ev.touches);
        if (dist >= 16) {
          pinching = true;
          startDistance = dist;
          startFontSize = this.fontSize;
          lastAppliedFontSize = startFontSize;
          lastEmitAt = 0;
          this.lastTouchGestureAt = performance.now();
          this._showFontHud(lastAppliedFontSize, { persistVisible: true });
          if (ev.cancelable) ev.preventDefault();
        }
      } else if (pinching && ev.touches.length !== 2) {
        pinching = false;
        this.lastTouchGestureAt = performance.now();
        this._showFontHud(lastAppliedFontSize, { persistVisible: false });
      }
    };

    const onPinchMove = (ev) => {
      if (ev.touches.length !== 2) return;
      if (ev.cancelable) ev.preventDefault();
      ev.stopPropagation();

      const dist = getTouchDistance(ev.touches);
      if (dist < 12) return;

      if (!pinching || startDistance < 12) {
        pinching = true;
        startDistance = dist;
        startFontSize = this.fontSize;
        lastAppliedFontSize = startFontSize;
        this.lastTouchGestureAt = performance.now();
        this._showFontHud(lastAppliedFontSize, { persistVisible: true });
        return;
      }

      const scale = dist / startDistance;
      const rawNext = startFontSize * scale;
      const clampedNext = clampTerminalFontSize(rawNext, getDefaultTerminalFontSize(true));
      const now = performance.now();
      if (
        clampedNext !== lastAppliedFontSize &&
        Math.abs(rawNext - lastAppliedFontSize) >= 0.55 &&
        now - lastEmitAt >= 45
      ) {
        lastAppliedFontSize = clampedNext;
        lastEmitAt = now;
        this.lastTouchGestureAt = now;
        this.setFontSize(clampedNext, { showHud: true, activePinch: true });
      }
    };

    const onPinchEnd = (ev) => {
      if (!pinching) return;
      if (ev.touches.length < 2) {
        pinching = false;
        this.lastTouchGestureAt = performance.now();
        this._showFontHud(lastAppliedFontSize, { persistVisible: false });
      }
    };

    const onGestureBlock = (ev) => {
      if (ev.cancelable) ev.preventDefault();
    };

    hostEl.addEventListener('wheel', onWheel, { passive: false, capture: true });
    hostEl.addEventListener('touchstart', onPinchStart, { passive: false, capture: true });
    hostEl.addEventListener('touchmove', onPinchMove, { passive: false, capture: true });
    hostEl.addEventListener('touchend', onPinchEnd, { passive: true, capture: true });
    hostEl.addEventListener('touchcancel', onPinchEnd, { passive: true, capture: true });
    hostEl.addEventListener('gesturestart', onGestureBlock, { passive: false });
    hostEl.addEventListener('gesturechange', onGestureBlock, { passive: false });

    return () => {
      hostEl.removeEventListener('wheel', onWheel, true);
      hostEl.removeEventListener('touchstart', onPinchStart, true);
      hostEl.removeEventListener('touchmove', onPinchMove, true);
      hostEl.removeEventListener('touchend', onPinchEnd, true);
      hostEl.removeEventListener('touchcancel', onPinchEnd, true);
      hostEl.removeEventListener('gesturestart', onGestureBlock);
      hostEl.removeEventListener('gesturechange', onGestureBlock);
    };
  }

  _shouldUseRemoteScroll() {
    if (!this.term) return false;
    const mouseMode = this.term.modes?.mouseTrackingMode || 'none';
    const isAlt = this.term.buffer?.active?.type === 'alternate';
    return mouseMode !== 'none' || isAlt;
  }

  _emitRemoteWheel(direction, steps, clientX, clientY, { trackState = true } = {}) {
    if (!this.term || !this.container || steps <= 0) return false;
    const screenEl = this.container.querySelector('.xterm-screen') || this.container;
    const screenRect = screenEl.getBoundingClientRect();
    const { col, row, pxX, pxY } = clientPointToTerminalCell({
      clientX,
      clientY,
      screenRect,
      cols: this.term.cols,
      rows: this.term.rows,
    });
    const mouseTrackingMode = this.term.modes?.mouseTrackingMode || 'none';
    const mouseEncoding = this.term._core?.coreMouseService?.activeEncoding || 'SGR';
    const isAlternateBuffer = this.term.buffer?.active?.type === 'alternate';
    const applicationCursorKeysMode = Boolean(this.term.modes?.applicationCursorKeysMode);

    const seq = encodeMouseWheelSequence({
      direction,
      col,
      row,
      pxX,
      pxY,
      mouseTrackingMode,
      mouseEncoding,
      isAlternateBuffer,
      applicationCursorKeysMode,
      steps,
    });
    if (!seq) return false;
    const sent = this._sendInput(seq);
    if (sent && trackState) {
      this._noteRemoteScrollDirection(direction, steps);
    }
    return sent;
  }

  _attachTouchScrollController(hostEl, term) {
    let disposed = false;
    let touchStartX = null;
    let touchStartY = null;
    let touchStartAt = 0;
    let touchLastX = null;
    let touchLastY = null;
    let touchLastMoveAt = 0;
    let touchVelocityY = 0;
    let touchAxis = 'none';
    let touchAccumPx = 0;
    let touchLocalAccumPx = 0;
    let lastTouchScrollMode = 'none';

    const getCellHeightPx = () => {
      const screenEl = hostEl.querySelector('.xterm-screen') || hostEl;
      const h = screenEl.getBoundingClientRect().height;
      const rows = Math.max(1, term.rows || 24);
      return h > 0 ? Math.max(8, h / rows) : 16;
    };

    let vertMomentumRafId = null;
    let remoteMomentumTimer = null;
    let pendingRemoteWheel = null;
    let remoteWheelFlushTimer = null;
    let lastRemoteWheelFlushAt = 0;

    const cancelAllMomentum = () => {
      if (vertMomentumRafId !== null) {
        cancelAnimationFrame(vertMomentumRafId);
        vertMomentumRafId = null;
      }
      if (remoteMomentumTimer !== null) {
        clearTimeout(remoteMomentumTimer);
        remoteMomentumTimer = null;
      }
    };
    this.cancelMomentumFn = cancelAllMomentum;

    const flushRemoteWheel = () => {
      if (remoteWheelFlushTimer !== null) {
        clearTimeout(remoteWheelFlushTimer);
        remoteWheelFlushTimer = null;
      }
      const queued = pendingRemoteWheel;
      pendingRemoteWheel = null;
      if (!queued || queued.steps <= 0 || disposed) return;
      lastRemoteWheelFlushAt = performance.now();
      this._emitRemoteWheel(
        queued.dir,
        Math.min(10, queued.steps),
        queued.clientX,
        queued.clientY,
      );
    };

    const queueRemoteWheel = (dir, steps, clientX, clientY) => {
      if (steps <= 0) return;
      if (pendingRemoteWheel && pendingRemoteWheel.dir === dir) {
        pendingRemoteWheel.steps = Math.min(10, pendingRemoteWheel.steps + steps);
        pendingRemoteWheel.clientX = clientX;
        pendingRemoteWheel.clientY = clientY;
      } else {
        if (pendingRemoteWheel) {
          flushRemoteWheel();
        }
        pendingRemoteWheel = { dir, steps: Math.min(10, steps), clientX, clientY };
      }
      const elapsed = performance.now() - lastRemoteWheelFlushAt;
      if (elapsed >= REMOTE_WHEEL_COALESCE_MS) {
        flushRemoteWheel();
      } else if (remoteWheelFlushTimer === null) {
        remoteWheelFlushTimer = setTimeout(
          flushRemoteWheel,
          Math.max(10, REMOTE_WHEEL_COALESCE_MS - elapsed),
        );
      }
    };

    const startVerticalLocalMomentum = (initialVelocityPxPerMs) => {
      if (vertMomentumRafId !== null) {
        cancelAnimationFrame(vertMomentumRafId);
        vertMomentumRafId = null;
      }
      let velocity = Math.max(-3.8, Math.min(3.8, initialVelocityPxPerMs));
      if (Math.abs(velocity) < 0.12) return;
      let prevTime = performance.now();
      let accumPx = 0;
      const step = (now) => {
        if (disposed || !hostEl.isConnected || this.selectMode) {
          vertMomentumRafId = null;
          return;
        }
        const dt = Math.min(32, Math.max(4, now - prevTime));
        prevTime = now;
        const buf = term.buffer?.active;
        if (buf && buf.baseY > 0) {
          const cellH = getCellHeightPx();
          accumPx += velocity * dt;
          const lineSteps = Math.trunc(accumPx / cellH);
          if (lineSteps !== 0) {
            accumPx -= lineSteps * cellH;
            const prevY = buf.viewportY;
            const nextY = Math.max(0, Math.min(buf.baseY, prevY - lineSteps));
            term.scrollToLine(nextY);
            this._syncScrollState();
            if (nextY === prevY) {
              vertMomentumRafId = null;
              return;
            }
          }
          velocity *= Math.pow(0.93, dt / 16.67);
          if (Math.abs(velocity) < 0.04) {
            vertMomentumRafId = null;
            return;
          }
          vertMomentumRafId = requestAnimationFrame(step);
          return;
        }
        vertMomentumRafId = null;
      };
      vertMomentumRafId = requestAnimationFrame(step);
    };

    const startRemoteWheelMomentum = (initialVelocityPxPerMs, clientX, clientY) => {
      if (remoteMomentumTimer !== null) {
        clearTimeout(remoteMomentumTimer);
        remoteMomentumTimer = null;
      }
      const speed = Math.abs(initialVelocityPxPerMs);
      if (speed < 0.35) return;
      const dir = initialVelocityPxPerMs > 0 ? 'up' : 'down';
      const pulses = speed > 1.35 ? [4, 2, 1] : speed > 0.7 ? [2, 1] : [1];
      let idx = 0;
      const tick = () => {
        if (disposed || this.selectMode || idx >= pulses.length || !this._shouldUseRemoteScroll()) {
          remoteMomentumTimer = null;
          return;
        }
        this._emitRemoteWheel(dir, pulses[idx], clientX, clientY);
        idx += 1;
        if (idx < pulses.length) {
          remoteMomentumTimer = setTimeout(tick, 55);
        } else {
          remoteMomentumTimer = null;
        }
      };
      remoteMomentumTimer = setTimeout(tick, 48);
    };

    const onTouchStart = (ev) => {
      cancelAllMomentum();
      this.lastTouchSeenAt = performance.now();
      const curTa = term.textarea;
      this.taWasFocusedAtTouchStart = Boolean(curTa && document.activeElement === curTa);
      this._updateMaxViewportHeight();

      if (this.selectMode || ev.touches.length !== 1) {
        touchStartX = null;
        touchStartY = null;
        touchLastX = null;
        touchLastY = null;
        touchAxis = 'none';
        touchVelocityY = 0;
        touchAccumPx = 0;
        touchLocalAccumPx = 0;
        lastTouchScrollMode = 'none';
        return;
      }

      const touch = ev.touches[0];
      touchStartX = touch.clientX;
      touchStartY = touch.clientY;
      touchStartAt = performance.now();
      touchLastX = touchStartX;
      touchLastY = touchStartY;
      touchLastMoveAt = touchStartAt;
      touchVelocityY = 0;
      touchAxis = 'none';
      touchAccumPx = 0;
      touchLocalAccumPx = 0;
      lastTouchScrollMode = 'none';
    };

    const onTouchMove = (ev) => {
      if (
        this.selectMode ||
        ev.touches.length !== 1 ||
        touchStartX === null ||
        touchStartY === null ||
        touchLastY === null
      ) {
        return;
      }
      const touch = ev.touches[0];
      const now = performance.now();
      let justLocked = false;

      if (touchAxis === 'none') {
        const totalDx = touch.clientX - touchStartX;
        const totalDy = touch.clientY - touchStartY;
        if (Math.hypot(totalDx, totalDy) < TOUCH_LOCK_THRESHOLD_PX) {
          ev.stopPropagation();
          return;
        }
        if (Math.abs(totalDx) > Math.abs(totalDy) * 1.35) {
          touchAxis = 'x';
          touchLastX = touch.clientX;
          touchLastY = touch.clientY;
          touchLastMoveAt = now;
          ev.stopPropagation();
          if (ev.cancelable) ev.preventDefault();
          return;
        }
        touchAxis = 'y';
        justLocked = true;
      }

      if (touchAxis === 'x') {
        touchLastX = touch.clientX;
        touchLastY = touch.clientY;
        touchLastMoveAt = now;
        ev.stopPropagation();
        if (ev.cancelable) ev.preventDefault();
        return;
      }

      const dy = justLocked ? touch.clientY - touchStartY : touch.clientY - touchLastY;
      const dt = Math.max(1, now - (justLocked ? touchStartAt : touchLastMoveAt));
      touchLastX = touch.clientX;
      touchLastY = touch.clientY;
      touchLastMoveAt = now;

      ev.stopPropagation();
      if (ev.cancelable) ev.preventDefault();
      if (dy === 0) return;

      const instVelY = dy / dt;
      touchVelocityY = justLocked ? instVelY : touchVelocityY * 0.35 + instVelY * 0.65;

      if (this._shouldUseRemoteScroll()) {
        lastTouchScrollMode = 'remote';
        if (touchAccumPx * dy < 0) touchAccumPx = 0;
        touchAccumPx += dy;
        const steps = Math.min(10, Math.floor(Math.abs(touchAccumPx) / TOUCH_REMOTE_STEP_PX));
        if (steps > 0) {
          touchAccumPx -= Math.sign(touchAccumPx) * steps * TOUCH_REMOTE_STEP_PX;
          queueRemoteWheel(dy > 0 ? 'up' : 'down', steps, touch.clientX, touch.clientY);
        }
        return;
      }

      const buf = term.buffer?.active;
      if (buf && buf.baseY > 0) {
        lastTouchScrollMode = 'local';
        const cellH = getCellHeightPx();
        if (touchLocalAccumPx * dy < 0) touchLocalAccumPx = 0;
        touchLocalAccumPx += dy;
        const lineSteps = Math.trunc(touchLocalAccumPx / cellH);
        if (lineSteps !== 0) {
          touchLocalAccumPx -= lineSteps * cellH;
          const nextY = Math.max(0, Math.min(buf.baseY, buf.viewportY - lineSteps));
          term.scrollToLine(nextY);
          this._syncScrollState();
        }
        return;
      }
      const viewportEl = hostEl.querySelector('.xterm-viewport');
      if (viewportEl && viewportEl.scrollHeight > viewportEl.clientHeight + 1) {
        const maxTop = viewportEl.scrollHeight - viewportEl.clientHeight;
        viewportEl.scrollTop = Math.max(0, Math.min(maxTop, viewportEl.scrollTop - dy));
        lastTouchScrollMode = 'local';
      }
    };

    const onTouchEnd = (ev) => {
      const now = performance.now();
      const endTouch = ev.changedTouches?.length > 0 ? ev.changedTouches[0] : null;
      const clientX = endTouch?.clientX ?? touchLastX ?? 0;
      const clientY = endTouch?.clientY ?? touchLastY ?? 0;

      if (touchAxis !== 'none') {
        this.lastTouchGestureAt = now;
        if (touchAxis === 'y') {
          flushRemoteWheel();
          if (now - touchLastMoveAt < 95) {
            if (lastTouchScrollMode === 'local' && Math.abs(touchVelocityY) > 0.12) {
              startVerticalLocalMomentum(touchVelocityY);
            } else if (lastTouchScrollMode === 'remote' && Math.abs(touchVelocityY) > 0.35) {
              startRemoteWheelMomentum(touchVelocityY, clientX, clientY);
            }
          }
        }
      }

      touchStartX = null;
      touchStartY = null;
      touchLastX = null;
      touchLastY = null;
      touchVelocityY = 0;
      touchAxis = 'none';
      touchAccumPx = 0;
      touchLocalAccumPx = 0;
      lastTouchScrollMode = 'none';
    };

    hostEl.addEventListener('touchstart', onTouchStart, { passive: true, capture: true });
    hostEl.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
    hostEl.addEventListener('touchend', onTouchEnd, { passive: true, capture: true });
    hostEl.addEventListener('touchcancel', onTouchEnd, { passive: true, capture: true });

    return () => {
      disposed = true;
      cancelAllMomentum();
      if (this.cancelMomentumFn === cancelAllMomentum) {
        this.cancelMomentumFn = null;
      }
      if (remoteWheelFlushTimer !== null) {
        clearTimeout(remoteWheelFlushTimer);
        remoteWheelFlushTimer = null;
      }
      pendingRemoteWheel = null;
      hostEl.removeEventListener('touchstart', onTouchStart, true);
      hostEl.removeEventListener('touchmove', onTouchMove, true);
      hostEl.removeEventListener('touchend', onTouchEnd, true);
      hostEl.removeEventListener('touchcancel', onTouchEnd, true);
    };
  }

  _syncTextareaMobileLock() {
    const ta = this.term?.textarea;
    if (!ta) return;
    if (isMobileTerminalEnv()) {
      ta.setAttribute('inputmode', 'none');
      ta.readOnly = true;
      ta.tabIndex = -1;
      ta.setAttribute('aria-hidden', 'true');
      if (document.activeElement === ta) {
        try {
          ta.blur();
        } catch {
          /* ignore */
        }
      }
    } else {
      ta.removeAttribute('inputmode');
      ta.readOnly = false;
      ta.tabIndex = 0;
      ta.removeAttribute('aria-hidden');
    }
  }

  _attachClickFocusHandler(hostEl, term) {
    this._syncTextareaMobileLock();

    const ta = term.textarea;
    const onTextareaFocus = () => {
      if (!isMobileTerminalEnv()) return;
      this._syncTextareaMobileLock();
      try {
        ta?.blur();
      } catch {
        /* ignore */
      }
    };
    ta?.addEventListener('focus', onTextareaFocus);

    // On mobile/touch devices with the WeChat bottom composer, stop synthetic `mousedown`
    // in capture phase BEFORE xterm.js's bubble listener on `.xterm-screen` runs
    // `e.preventDefault(); this.focus()`, which would steal focus into `.xterm-helper-textarea`.
    const onMouseDownCapture = (ev) => {
      if (!isMobileTerminalEnv()) return;
      ev.stopPropagation();
      this._syncTextareaMobileLock();
    };
    hostEl.addEventListener('mousedown', onMouseDownCapture, true);

    const onViewportSync = () => {
      this._syncTextareaMobileLock();
    };
    window.addEventListener('resize', onViewportSync);
    window.addEventListener('orientationchange', onViewportSync);

    const onClick = () => {
      if (this.selectMode) return;
      // On mobile/touch devices the WeChat-style bottom composer owns keyboard input, so tapping
      // the terminal canvas NEVER pops up xterm's hidden textarea or fights the composer.
      if (isMobileTerminalEnv()) {
        this._syncTextareaMobileLock();
        return;
      }
      const now = performance.now();
      if (now - this.lastTouchGestureAt < 260) {
        return;
      }
      if (term.hasSelection?.()) {
        return;
      }
      this.focus();
    };

    hostEl.addEventListener('click', onClick);
    return () => {
      ta?.removeEventListener('focus', onTextareaFocus);
      hostEl.removeEventListener('mousedown', onMouseDownCapture, true);
      window.removeEventListener('resize', onViewportSync);
      window.removeEventListener('orientationchange', onViewportSync);
      hostEl.removeEventListener('click', onClick);
    };
  }

  _attachWakeListeners() {
    const onWakeOrOnline = () => {
      if (!this.shouldStayConnected) return;
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      const activeWs = this.ws;
      if (
        !activeWs ||
        activeWs.readyState === WebSocket.CLOSED ||
        activeWs.readyState === WebSocket.CLOSING
      ) {
        this.reconnectAttempt = 0;
        this.connect({ reset: false });
      } else if (activeWs.readyState === WebSocket.OPEN) {
        this._probeLiveness(activeWs, 3200);
      }
    };

    document.addEventListener('visibilitychange', onWakeOrOnline);
    window.addEventListener('online', onWakeOrOnline);
    window.addEventListener('focus', onWakeOrOnline);
    window.addEventListener('pageshow', onWakeOrOnline);

    return () => {
      document.removeEventListener('visibilitychange', onWakeOrOnline);
      window.removeEventListener('online', onWakeOrOnline);
      window.removeEventListener('focus', onWakeOrOnline);
      window.removeEventListener('pageshow', onWakeOrOnline);
    };
  }

  _clearSocketWatchers() {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.livenessTimer !== null) {
      clearTimeout(this.livenessTimer);
      this.livenessTimer = null;
    }
  }

  _clearLivenessWatch() {
    if (this.livenessTimer !== null) {
      clearTimeout(this.livenessTimer);
      this.livenessTimer = null;
    }
  }

  _probeLiveness(socket, timeoutMs = HEARTBEAT_TIMEOUT_MS) {
    if (!socket || this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify({ type: 'ping' }));
    } catch {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      return;
    }
    this._clearLivenessWatch();
    this.livenessTimer = setTimeout(() => {
      this.livenessTimer = null;
      if (this.ws === socket && socket.readyState === WebSocket.OPEN) {
        try {
          socket.close();
        } catch {
          /* ignore */
        }
      }
    }, timeoutMs);
  }

  mount(el) {
    if (!el) return false;
    if (this.container === el && this.term) {
      this.fit();
      return true;
    }

    const TerminalCtor = window.Terminal;
    const FitAddonCtor = window.FitAddon?.FitAddon || window.FitAddon;
    if (typeof TerminalCtor !== 'function') {
      this._setStatus('disconnected', t('assistant.xtermNotLoaded'));
      return false;
    }

    if (this.term) {
      this.dispose();
    }

    this.container = el;
    el.innerHTML = '';
    this.fontSize = readStoredTerminalFontSize(isMobileTerminalEnv());
    this.themeMode = readStoredTerminalTheme();
    this._updateMaxViewportHeight();

    this.term = new TerminalCtor({
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: this.fontSize,
      lineHeight: 1.22,
      fontWeight: '400',
      fontWeightBold: '600',
      letterSpacing: 0,
      cursorBlink: true,
      cursorStyle: 'block',
      cursorWidth: 2,
      scrollback: 5000,
      macOptionIsMeta: true,
      convertEol: false,
      theme: getTerminalTheme(this.themeMode),
    });

    if (typeof FitAddonCtor === 'function') {
      this.fitAddon = new FitAddonCtor();
      this.term.loadAddon(this.fitAddon);
    }

    // Terminal-only font zoom (Ctrl/Cmd +/-/0) + Kitty Ctrl+C copy-when-selected + Ctrl+V text/image paste
    this.term.attachCustomKeyEventHandler((ev) => {
      // Allow browser native Alt+1..9 tab switching
      if (
        ev.altKey &&
        !ev.ctrlKey &&
        !ev.metaKey &&
        !ev.shiftKey &&
        (/^[1-9]$/.test(ev.key) || /^Digit[1-9]$/.test(ev.code))
      ) {
        return false;
      }

      if (ev.type === 'keydown' && (ev.ctrlKey || ev.metaKey) && !ev.altKey) {
        if (
          ev.key === '+' ||
          ev.key === '=' ||
          ev.code === 'Equal' ||
          ev.code === 'NumpadAdd'
        ) {
          ev.preventDefault();
          ev.stopPropagation();
          this.setFontSize((prev) => prev + 1, { showHud: true });
          return false;
        }
        if (
          !ev.shiftKey &&
          (ev.key === '-' || ev.code === 'Minus' || ev.code === 'NumpadSubtract')
        ) {
          ev.preventDefault();
          ev.stopPropagation();
          this.setFontSize((prev) => prev - 1, { showHud: true });
          return false;
        }
        if (
          !ev.shiftKey &&
          (ev.key === '0' || ev.code === 'Digit0' || ev.code === 'Numpad0')
        ) {
          ev.preventDefault();
          ev.stopPropagation();
          this.setFontSize(getDefaultTerminalFontSize(isMobileTerminalEnv()), { showHud: true });
          return false;
        }
      }

      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
        const key = (ev.key || '').toLowerCase();
        if (ev.type === 'keypress') {
          if (key === 'v' || (key === 'c' && (ev.shiftKey || ev.metaKey || this.term.hasSelection()))) {
            return false;
          }
          return true;
        }
        if (ev.type === 'keydown') {
          // Copy: Ctrl+C (when selection exists), Ctrl+Shift+C, Cmd+C
          if (key === 'c') {
            if (this.term.hasSelection()) {
              ev.preventDefault();
              ev.stopPropagation();
              const sel = this.getSelectionText();
              if (sel) {
                this.lastCopiedSelection = sel;
                this.lastCopiedAt = performance.now();
                void copyToClipboard(sel).then((ok) => {
                  if (ok) this._showFeedbackHud(t('assistant.copied'), 'ok');
                });
              }
              if (!ev.shiftKey && !ev.metaKey) {
                // Clear selection so a second plain Ctrl+C sends SIGINT (\x03) cleanly
                this.term.clearSelection();
              }
              return false;
            }
            if (ev.shiftKey || ev.metaKey) {
              return false;
            }
            return true;
          }

          // Paste: Ctrl+V, Ctrl+Shift+V, Cmd+V (text OR image via pasteAssistantTerminalImage)
          if (key === 'v') {
            if (this.term.hasSelection()) {
              this.term.clearSelection();
            }
            const isPlainCtrlV = ev.ctrlKey && !ev.shiftKey && !ev.metaKey;
            this.lastPlainCtrlVAt = isPlainCtrlV ? performance.now() : -Infinity;
            this._scheduleClipboardReadFallback(isPlainCtrlV);
            return false;
          }
        }
      }

      return true;
    });

    this.term.open(el);

    // Order matters in capture phase:
    // 1) Paste & clipboard interceptors run before xterm helper textarea listeners
    // 2) Two-finger pinch zoom runs before single-finger touch selection & scroll
    // 3) Toggle-only in-place touch selection runs before touch scroll when selectMode === true
    // 4) Single-finger touch scroll runs before xterm bubble listeners when selectMode === false
    this.cleanupFns.push(
      this._attachPasteAndClipboardController(el, this.term),
      this._attachZoomHandlers(el),
      this._attachTouchSelectionController(el, this.term),
      this._attachTouchScrollController(el, this.term),
      this._attachClickFocusHandler(el, this.term),
      this._attachWakeListeners(),
    );

    this.dataDisposable = this.term.onData((data) => {
      if (data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~')) {
        this._sendPaste(data.slice(6, -6));
      } else {
        this._dispatchKeyboardInput(data);
      }
    });

    this.binaryDisposable = this.term.onBinary((data) => {
      this._sendInput(data);
    });

    this.resizeDisposable = this.term.onResize(({ cols, rows }) => {
      this.callbacks.onResize?.(cols, rows);
      this._sendResize(cols, rows);
    });

    this.scrollDisposable = this.term.onScroll(() => {
      this._syncScrollState();
      if (this.selectMode) {
        this._syncSelectionHud();
      }
    });

    this.selectionDisposable = this.term.onSelectionChange(() => {
      // Guard against accidental touch-synthesized selections when selectMode is OFF
      if (
        !this.selectMode &&
        performance.now() - this.lastTouchSeenAt < 900 &&
        this.term.hasSelection()
      ) {
        this.term.clearSelection();
        return;
      }
      if (this.selectMode) {
        this._syncSelectionHud();
      }
    });

    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => {
        clearTimeout(this.fitTimer);
        this.fitTimer = setTimeout(() => {
          if (this.selectMode) {
            this.pendingRefit = true;
            this._syncSelectionHud();
            return;
          }
          this.fit();
        }, 60);
      });
      this.ro.observe(el);
    }

    this.callbacks.onFontSizeChange?.(this.fontSize);
    this.callbacks.onThemeChange?.(this.themeMode);
    this.fit();
    return true;
  }

  _sendInput(data) {
    if (!data) return false;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'input', data }));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  _sendResize(cols, rows, force = false) {
    const c = Number(cols);
    const r = Number(rows);
    if (!Number.isFinite(c) || !Number.isFinite(r) || c < 2 || r < 2) return;
    if (!force && c === this.lastSentCols && r === this.lastSentRows) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.lastSentCols = c;
      this.lastSentRows = r;
      try {
        this.ws.send(JSON.stringify({ type: 'resize', cols: c, rows: r }));
      } catch {
        /* ignore transient send error */
      }
    }
  }

  getDimensions() {
    if (!this.term) return { cols: 100, rows: 36 };
    return { cols: this.term.cols || 100, rows: this.term.rows || 36 };
  }

  fit() {
    if (!this.term || !this.container) return false;
    this._syncTextareaMobileLock();
    if (this.selectMode) {
      this.pendingRefit = true;
      this._syncSelectionHud();
      return false;
    }
    const rect = this.container.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return false;
    try {
      if (this.fitAddon) {
        this.fitAddon.fit();
      }
      const { cols, rows } = this.getDimensions();
      this.callbacks.onResize?.(cols, rows);
      this._sendResize(cols, rows);
      this._syncScrollState();
      return true;
    } catch {
      return false;
    }
  }

  focus() {
    if (!this.term) return;
    if (isMobileTerminalEnv()) {
      this._syncTextareaMobileLock();
      return;
    }
    const ta = this.term.textarea;
    try {
      if (ta) {
        ta.focus({ preventScroll: true });
      } else {
        this.term.focus();
      }
    } catch {
      try {
        this.term.focus();
      } catch {
        /* ignore */
      }
    }
  }

  connect({ reset = false } = {}) {
    if (!this.term) return;
    this.shouldStayConnected = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;

    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      if (!reset) {
        this.fit();
        return;
      }
      this._closeSocketSilently();
    }

    if (reset) {
      if (this.selectMode) {
        this.exitSelectMode();
      }
      this.remoteScrolledUp = false;
      this.remoteScrollUpDepth = 0;
      this.hasUnseenOutput = false;
      this.isAtBottom = true;
      try {
        this.term.reset();
      } catch {
        /* ignore */
      }
    }

    this.fit();
    const { cols, rows } = this.getDimensions();
    const url = this._buildWsUrl(cols, rows);
    this._setStatus('connecting');

    let socket;
    try {
      socket = new WebSocket(url);
    } catch (err) {
      this._setStatus('disconnected', err?.message || t('assistant.wsConnectFailed'));
      this._scheduleReconnect();
      return;
    }

    socket.binaryType = 'arraybuffer';
    this.ws = socket;

    socket.addEventListener('open', () => {
      if (this.ws !== socket) return;
      this.reconnectAttempt = 0;
      this.lastSentCols = cols;
      this.lastSentRows = rows;
      this._setStatus('connected');
      this.fit();
      const dims = this.getDimensions();
      this._sendResize(dims.cols, dims.rows, false);

      this._clearSocketWatchers();
      this.heartbeatTimer = setInterval(() => {
        if (document.visibilityState === 'hidden') return;
        this._probeLiveness(socket);
      }, HEARTBEAT_INTERVAL_MS);

      if (this.pendingTextQueue.length > 0) {
        const queued = this.pendingTextQueue.splice(0);
        for (const chunk of queued) {
          this._sendInput(chunk);
        }
      }
    });

    socket.addEventListener('message', (ev) => {
      if (this.ws !== socket || !this.term) return;
      this._clearLivenessWatch();
      const payload = ev.data;
      if (payload instanceof ArrayBuffer) {
        if (payload.byteLength > 0) {
          this._writeTermOutput(new Uint8Array(payload));
        }
        return;
      }
      if (typeof Blob !== 'undefined' && payload instanceof Blob) {
        payload
          .arrayBuffer()
          .then((buf) => {
            if (this.ws === socket && this.term && buf.byteLength > 0) {
              this._writeTermOutput(new Uint8Array(buf));
            }
          })
          .catch(() => {});
        return;
      }
      if (typeof payload === 'string') {
        let parsed = null;
        try {
          parsed = JSON.parse(payload);
        } catch {
          this._writeTermOutput(payload);
          return;
        }
        if (parsed && typeof parsed === 'object') {
          if (parsed.type === 'pong') {
            return;
          }
          if (parsed.type === 'meta') {
            this.callbacks.onMeta?.(parsed);
          } else if (parsed.type === 'error' && (parsed.message || parsed.error)) {
            this.callbacks.onError?.(parsed.message || parsed.error);
          } else if (parsed.type === 'output' && typeof parsed.data === 'string') {
            this._writeTermOutput(parsed.data);
          }
        }
      }
    });

    socket.addEventListener('error', () => {
      if (this.ws !== socket) return;
    });

    socket.addEventListener('close', (ev) => {
      if (this.ws !== socket) return;
      this._clearSocketWatchers();
      this.ws = null;
      const isSessionRestart = ev?.code === 1012;
      const reason = isSessionRestart ? t('assistant.sessionSwitched') : ev?.reason || '';
      this._setStatus('disconnected', reason);
      if (this.shouldStayConnected) {
        this._scheduleReconnect({ fast: isSessionRestart, reset: isSessionRestart });
      }
    });
  }

  _closeSocketSilently() {
    this._clearSocketWatchers();
    const old = this.ws;
    this.ws = null;
    if (old) {
      try {
        old.close(1000, 'client_switch');
      } catch {
        /* ignore */
      }
    }
  }

  _scheduleReconnect({ fast = false, reset = false } = {}) {
    if (!this.shouldStayConnected) return;
    clearTimeout(this.reconnectTimer);
    const delay = fast
      ? 350
      : RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    if (!fast) this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      if (this.shouldStayConnected) {
        this.connect({ reset });
      }
    }, delay);
  }

  disconnect() {
    this.shouldStayConnected = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    for (const id of this.composerSubmitTimers.splice(0)) clearTimeout(id);
    for (const id of this.scrollBottomTimers.splice(0)) clearTimeout(id);
    this._clearSocketWatchers();
    this.pendingTextQueue = [];
    if (this.selectMode) {
      this.selectMode = false;
      this.selectionEndpoints = null;
      this.handleDragState = null;
      this.pendingPtyChunks = [];
      this.pendingPtyBytes = 0;
      this.container?.classList.remove('is-selecting');
      this.callbacks.onSelectModeChange?.(false);
      this._syncSelectionHud();
    }
    this._closeSocketSilently();
    this._setStatus('idle');
  }

  reconnect({ reset = true } = {}) {
    this.reconnectAttempt = 0;
    this._closeSocketSilently();
    this.connect({ reset });
  }

  sendText(str) {
    if (typeof str !== 'string' || !str) return false;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const ok = this._sendInput(str);
      if (!isMobileTerminalEnv()) this.focus();
      return ok;
    }
    this.pendingTextQueue.push(str);
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
      this.connect({ reset: false });
    }
    if (!isMobileTerminalEnv()) this.focus();
    return true;
  }

  isConnected() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  dispose() {
    this.disconnect();
    clearTimeout(this.fitTimer);
    clearTimeout(this.fontResizeTimer);
    clearTimeout(this.pinchHudTimer);
    clearTimeout(this.feedbackHudTimer);
    clearTimeout(this.pasteFallbackTimer);
    this.fitTimer = null;
    this.fontResizeTimer = null;
    this.pinchHudTimer = null;
    this.feedbackHudTimer = null;
    this.pasteFallbackTimer = null;

    if (this.pinchHudEl) {
      try {
        this.pinchHudEl.remove();
      } catch {
        /* ignore */
      }
      this.pinchHudEl = null;
    }
    if (this.feedbackHudEl) {
      try {
        this.feedbackHudEl.remove();
      } catch {
        /* ignore */
      }
      this.feedbackHudEl = null;
    }

    for (const fn of this.cleanupFns.splice(0)) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }

    if (this.ro) {
      this.ro.disconnect();
      this.ro = null;
    }
    this.dataDisposable?.dispose?.();
    this.binaryDisposable?.dispose?.();
    this.resizeDisposable?.dispose?.();
    this.scrollDisposable?.dispose?.();
    this.selectionDisposable?.dispose?.();
    this.dataDisposable = null;
    this.binaryDisposable = null;
    this.resizeDisposable = null;
    this.scrollDisposable = null;
    this.selectionDisposable = null;
    if (this.term) {
      try {
        this.term.dispose();
      } catch {
        /* ignore */
      }
      this.term = null;
    }
    this.fitAddon = null;
    this.container = null;
  }
}
