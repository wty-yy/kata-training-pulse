// ============================================================================
// Embedded Live agy Web Terminal (xterm.js + FitAddon + RFC 6455 WebSocket)
// Mobile & desktop terminal ergonomics:
// - Capture-phase single-finger touch scroll (SGR/X10/Alt wheel + local 1:1 momentum)
// - Two-finger pinch-to-zoom + Ctrl/Meta +/-/0 & Ctrl+Wheel font zoom
// - Reliable Android tap-to-focus & Back-dismissed soft-keyboard re-open
// - Two-tier atomic bracketed paste (DOM paste / insertFromPaste / bulk insertText / onData)
// - WebSocket ping/pong liveness watchdog & mobile visibility/online wake recovery
// ============================================================================

import {
  clampTerminalFontSize,
  clientPointToTerminalCell,
  encodeMouseWheelSequence,
  formatBracketedPastePayload,
  getDefaultTerminalFontSize,
  shouldUseAtomicPaste,
} from './terminal_helpers.js';
import { t } from './i18n.js';

const TERMINAL_THEME = {
  background: '#0D1117',
  foreground: '#E6EDF3',
  cursor: '#58A6FF',
  cursorAccent: '#0D1117',
  selectionBackground: 'rgba(56, 139, 253, 0.35)',
  selectionForeground: '#FFFFFF',
  black: '#484F58',
  red: '#FF7B72',
  green: '#3FB950',
  yellow: '#D29922',
  blue: '#58A6FF',
  magenta: '#BC8CFF',
  cyan: '#39C5CF',
  white: '#B1BAC4',
  brightBlack: '#6E7681',
  brightRed: '#FFA198',
  brightGreen: '#56D364',
  brightYellow: '#E3B341',
  brightBlue: '#79C0FF',
  brightMagenta: '#D2A8FF',
  brightCyan: '#56D4DD',
  brightWhite: '#F0F6FC',
};

const TERMINAL_FONT_FAMILY =
  '"JetBrains Mono", "Fira Code", "Cascadia Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

const DESKTOP_FONT_STORAGE_KEY = 'training_pulse_term_font_desktop_v1';
const MOBILE_FONT_STORAGE_KEY = 'training_pulse_term_font_mobile_v1';

const RECONNECT_DELAYS_MS = [800, 1600, 3000, 5000];
const HEARTBEAT_INTERVAL_MS = 15000;
const HEARTBEAT_TIMEOUT_MS = 4500;
const TOUCH_LOCK_THRESHOLD_PX = 8;
const TOUCH_REMOTE_STEP_PX = 18;
const REMOTE_WHEEL_COALESCE_MS = 32;

function isMobileEnvironment() {
  if (typeof window === 'undefined') return false;
  if (window.innerWidth <= 640) return true;
  return Boolean(window.matchMedia?.('(pointer: coarse)')?.matches);
}

function getFontStorageKey(isMobile) {
  return isMobile ? MOBILE_FONT_STORAGE_KEY : DESKTOP_FONT_STORAGE_KEY;
}

function readStoredFontSize(isMobile) {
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

/**
 * Restores xterm.js's hidden helper textarea value after intercepting an `input`
 * event so xterm.js's `_handleAnyTextareaChanges` (scheduled on Android `keydown(229)`)
 * never observes `ta.value.length < prev.length` and emits a spurious `\x7f` Backspace.
 */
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
    this.pinchHudEl = null;
    this.reconnectAttempt = 0;
    this.shouldStayConnected = false;
    this.status = 'idle'; // 'idle' | 'connecting' | 'connected' | 'disconnected'
    this.lastSentCols = 0;
    this.lastSentRows = 0;
    this.pendingTextQueue = [];
    this.dataDisposable = null;
    this.binaryDisposable = null;
    this.resizeDisposable = null;
    this.cleanupFns = [];

    this.fontSize = readStoredFontSize(isMobileEnvironment());
    this.lastTouchGestureAt = 0;
    this.lastTouchSeenAt = 0;
    this.taWasFocusedAtTouchStart = false;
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

  _isKeyboardLikelyOpen() {
    const curVvH = this._updateMaxViewportHeight();
    return curVvH > 0 && this.maxVpHeight.maxH - curVvH > 120;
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

  setFontSize(nextSize, { persist = true, showHud = false, activePinch = false } = {}) {
    const mobile = isMobileEnvironment();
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

    if (this.term) {
      this.term.options.fontSize = resolved;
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

  _sendPaste(rawText) {
    if (!this.term || typeof rawText !== 'string' || !rawText) return false;
    const payload = formatBracketedPastePayload(
      rawText,
      Boolean(this.term.modes?.bracketedPasteMode),
    );
    if (!payload) return false;
    return this._sendInput(payload);
  }

  _attachPasteInterceptors(hostEl, term) {
    let pendingInsertFromPastePrev = null;

    const onDomPaste = (ev) => {
      const text = ev.clipboardData?.getData('text/plain') ?? '';
      ev.preventDefault();
      ev.stopImmediatePropagation();
      ev.stopPropagation();
      pendingInsertFromPastePrev = null;
      if (text) {
        this._sendPaste(text);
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

    hostEl.addEventListener('paste', onDomPaste, true);
    hostEl.addEventListener('beforeinput', onBeforeInput, true);
    hostEl.addEventListener('input', onInput, true);

    return () => {
      hostEl.removeEventListener('paste', onDomPaste, true);
      hostEl.removeEventListener('beforeinput', onBeforeInput, true);
      hostEl.removeEventListener('input', onInput, true);
    };
  }

  _attachZoomHandlers(hostEl) {
    let lastWheelZoomAt = 0;
    const onWheelZoom = (ev) => {
      if (!ev.ctrlKey && !ev.metaKey) return;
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

    hostEl.addEventListener('wheel', onWheelZoom, { passive: false, capture: true });
    hostEl.addEventListener('touchstart', onPinchStart, { passive: false, capture: true });
    hostEl.addEventListener('touchmove', onPinchMove, { passive: false, capture: true });
    hostEl.addEventListener('touchend', onPinchEnd, { passive: true, capture: true });
    hostEl.addEventListener('touchcancel', onPinchEnd, { passive: true, capture: true });
    hostEl.addEventListener('gesturestart', onGestureBlock, { passive: false });
    hostEl.addEventListener('gesturechange', onGestureBlock, { passive: false });

    return () => {
      hostEl.removeEventListener('wheel', onWheelZoom, true);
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

  _emitRemoteWheel(direction, steps, clientX, clientY) {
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
    return this._sendInput(seq);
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
    let touchAxis = 'none'; // 'none' | 'x' | 'y'
    let touchAccumPx = 0;
    let touchLocalAccumPx = 0;
    let lastTouchScrollMode = 'none'; // 'none' | 'local' | 'remote'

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
        if (disposed || !hostEl.isConnected) {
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
        if (disposed || idx >= pulses.length || !this._shouldUseRemoteScroll()) {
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

      if (ev.touches.length !== 1) {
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
          // Block xterm.js bubble listener before axis lock, but do NOT call preventDefault()
          // so gentle thumb wobble during a normal tap still triggers native click / keyboard!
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

      // touchAxis === 'y': apply full initial delta on lock so there is zero deadzone lag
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

      // Remote wheel path (tmux mouse on / agy alt-screen SGR wheel / alt-screen arrow fallback)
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

      // Local normal-buffer scrollback path (works on both xterm.js 6 ScrollableElement & 5.x viewport)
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

  _attachClickFocusHandler(hostEl, term) {
    const onClick = () => {
      const now = performance.now();
      if (now - this.lastTouchGestureAt < 260) {
        return;
      }
      if (term.hasSelection?.()) {
        return;
      }
      const ta = term.textarea;
      const wasAlreadyFocused = this.taWasFocusedAtTouchStart;
      this.taWasFocusedAtTouchStart = false;
      const isTouchInteraction =
        isMobileEnvironment() || (this.lastTouchSeenAt > 0 && now - this.lastTouchSeenAt < 10_000);

      if (ta) {
        const kbLikelyOpen = this._isKeyboardLikelyOpen();
        if (isTouchInteraction && wasAlreadyFocused && document.activeElement === ta) {
          // Android Chrome: Back dismisses soft keyboard while keeping textarea focused.
          // Force blur->focus ONLY when keyboard is closed so an already-open keyboard never flickers.
          if (!kbLikelyOpen) {
            ta.blur();
            try {
              ta.focus({ preventScroll: true });
            } catch {
              term.focus();
            }
          }
        } else if (document.activeElement !== ta) {
          try {
            ta.focus({ preventScroll: true });
          } catch {
            term.focus();
          }
        }
      } else {
        term.focus();
      }
    };

    hostEl.addEventListener('click', onClick);
    return () => hostEl.removeEventListener('click', onClick);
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
    this.fontSize = readStoredFontSize(isMobileEnvironment());
    this._updateMaxViewportHeight();

    this.term = new TerminalCtor({
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: this.fontSize,
      lineHeight: 1.24,
      letterSpacing: 0,
      cursorBlink: true,
      cursorStyle: 'block',
      scrollback: 5000,
      macOptionIsMeta: true,
      convertEol: false,
      theme: TERMINAL_THEME,
    });

    if (typeof FitAddonCtor === 'function') {
      this.fitAddon = new FitAddonCtor();
      this.term.loadAddon(this.fitAddon);
    }

    // Terminal-only font zoom (Ctrl/Meta +/-/0) + browser copy/paste on Ctrl+Shift+C / Ctrl+Shift+V
    this.term.attachCustomKeyEventHandler((ev) => {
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
          this.setFontSize(getDefaultTerminalFontSize(isMobileEnvironment()), { showHud: true });
          return false;
        }
      }
      if (ev.type === 'keydown' && ev.ctrlKey && ev.shiftKey) {
        const key = (ev.key || '').toLowerCase();
        if (key === 'c' && this.term.hasSelection()) {
          const sel = this.term.getSelection();
          if (sel && navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(sel).catch(() => {});
          }
          return false;
        }
        if (key === 'v') {
          return false;
        }
      }
      return true;
    });

    this.term.open(el);

    // Order matters in capture phase:
    // 1) Paste interceptors run before xterm.js helper textarea listeners
    // 2) Two-finger pinch zoom runs before single-finger touch scroll
    // 3) Single-finger touch scroll runs before xterm.js bubble listeners
    this.cleanupFns.push(
      this._attachPasteInterceptors(el, this.term),
      this._attachZoomHandlers(el),
      this._attachTouchScrollController(el, this.term),
      this._attachClickFocusHandler(el, this.term),
      this._attachWakeListeners(),
    );

    this.dataDisposable = this.term.onData((data) => {
      if (shouldUseAtomicPaste(data)) {
        this._sendPaste(data);
      } else {
        this._sendInput(data);
      }
    });

    this.binaryDisposable = this.term.onBinary((data) => {
      this._sendInput(data);
    });

    this.resizeDisposable = this.term.onResize(({ cols, rows }) => {
      this.callbacks.onResize?.(cols, rows);
      this._sendResize(cols, rows);
    });

    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => {
        clearTimeout(this.fitTimer);
        this.fitTimer = setTimeout(() => this.fit(), 60);
      });
      this.ro.observe(el);
    }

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
    const rect = this.container.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return false;
    try {
      if (this.fitAddon) {
        this.fitAddon.fit();
      }
      const { cols, rows } = this.getDimensions();
      this.callbacks.onResize?.(cols, rows);
      this._sendResize(cols, rows);
      return true;
    } catch {
      return false;
    }
  }

  focus() {
    if (!this.term) return;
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
          this.term.write(new Uint8Array(payload));
        }
        return;
      }
      if (typeof Blob !== 'undefined' && payload instanceof Blob) {
        payload
          .arrayBuffer()
          .then((buf) => {
            if (this.ws === socket && this.term && buf.byteLength > 0) {
              this.term.write(new Uint8Array(buf));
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
          // Non-JSON text fallback: write directly to terminal
          this.term.write(payload);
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
            this.term.write(parsed.data);
          }
        }
      }
    });

    socket.addEventListener('error', () => {
      if (this.ws !== socket) return;
      // Close event handles reconnect scheduling cleanly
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
    this._clearSocketWatchers();
    this.pendingTextQueue = [];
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
      this.focus();
      return ok;
    }
    this.pendingTextQueue.push(str);
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
      this.connect({ reset: false });
    }
    this.focus();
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
    this.fitTimer = null;
    this.fontResizeTimer = null;
    this.pinchHudTimer = null;

    if (this.pinchHudEl) {
      try {
        this.pinchHudEl.remove();
      } catch {
        /* ignore */
      }
      this.pinchHudEl = null;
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
    this.dataDisposable = null;
    this.binaryDisposable = null;
    this.resizeDisposable = null;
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
