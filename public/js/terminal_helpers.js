// ============================================================================
// Pure Terminal Interaction Helpers (Shared by Browser UI & Node Unit Tests)
// Mobile & desktop terminal input/scroll mechanics:
// - Two-tier atomic bracketed paste classifier & marker sanitizer
// - SGR / SGR_PIXELS / X10 / Alt-Screen wheel encoding for mobile touch scroll
// - Font size clamping & screen-coordinate cell mapping
// ============================================================================

const BRACKETED_PASTE_MARKER_RE = /\x1b\[20[01]~/g;

// ASCII control characters excluding TAB (\x09), LF (\x0a), and CR (\x0d).
// Blocks ESC (\x1b), Ctrl+C/D/Z, Backspace (\x7f), arrow/F-keys, SGR/X10 mouse
// sequences, and already-wrapped bracketed paste payloads.
const CONTROL_OR_ANSI_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export const ATOMIC_PASTE_NON_ASCII_THRESHOLD = 12;
export const ATOMIC_PASTE_UTF8_BYTE_THRESHOLD = 64;

export const DEFAULT_DESKTOP_FONT_SIZE = 13;
export const DEFAULT_MOBILE_FONT_SIZE = 12;
export const MIN_TERMINAL_FONT_SIZE = 8;
export const MAX_TERMINAL_FONT_SIZE = 22;

export function getDefaultTerminalFontSize(isMobile = false) {
  return isMobile ? DEFAULT_MOBILE_FONT_SIZE : DEFAULT_DESKTOP_FONT_SIZE;
}

export function clampTerminalFontSize(size, fallback = DEFAULT_DESKTOP_FONT_SIZE) {
  const n = Number(size);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_TERMINAL_FONT_SIZE, Math.min(MAX_TERMINAL_FONT_SIZE, Math.round(n)));
}

/**
 * Strips embedded bracketed-paste escape markers (`\x1b[200~` / `\x1b[201~`)
 * iteratively so pasted text can never prematurely terminate or spoof paste mode.
 */
export function sanitizePasteText(text) {
  if (!text) return '';
  let cleaned = String(text);
  while (BRACKETED_PASTE_MARKER_RE.test(cleaned)) {
    BRACKETED_PASTE_MARKER_RE.lastIndex = 0;
    cleaned = cleaned.replace(BRACKETED_PASTE_MARKER_RE, '');
  }
  BRACKETED_PASTE_MARKER_RE.lastIndex = 0;
  return cleaned;
}

/**
 * Two-tier input classifier:
 * - Tier 1 (`false`): fast interactive typing (short ASCII/CJK <= 12 non-ASCII chars & <= 64 UTF-8 bytes,
 *   Enter `\r`, Ctrl+*, Backspace, ESC/ANSI, SGR/X10 mouse sequences).
 * - Tier 2 (`true`): multiline text or bulk text bursts (> 12 non-ASCII code points or > 64 UTF-8 bytes)
 *   without control/ESC bytes, delivered atomically via bracketed paste.
 */
export function shouldUseAtomicPaste(text, opts = {}) {
  if (typeof text !== 'string' || !text) return false;

  // Never classify control keys, ESC/ANSI sequences, mouse reports, or already-bracketed payloads as paste
  if (CONTROL_OR_ANSI_RE.test(text)) {
    return false;
  }

  // Multiline check
  if (opts && opts.allowBareLineBreak) {
    if (text.includes('\n') || text.includes('\r')) {
      return true;
    }
  } else {
    // Enter in xterm.js is always `\r`; single `\n` is Ctrl+J
    if (text.includes('\n') && text.length > 1) {
      return true;
    }
    // Internal `\r` inside non-empty text (e.g. `a\rb`) is multiline; trailing `\r` (`ls\r`) or bare `\r` stays Tier 1
    const crIdx = text.indexOf('\r');
    if (crIdx !== -1 && crIdx < text.length - 1 && /[^\r\n]/.test(text)) {
      return true;
    }
  }

  let nonAscii = 0;
  let utf8Bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      utf8Bytes += 1;
    } else if (code <= 0x7ff) {
      nonAscii += 1;
      utf8Bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        nonAscii += 1;
        utf8Bytes += 4;
        i += 1;
      } else {
        nonAscii += 1;
        utf8Bytes += 3;
      }
    } else {
      nonAscii += 1;
      utf8Bytes += 3;
    }

    if (
      nonAscii > ATOMIC_PASTE_NON_ASCII_THRESHOLD ||
      utf8Bytes > ATOMIC_PASTE_UTF8_BYTE_THRESHOLD
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Formats clipboard / bulk-inserted text for direct PTY delivery, wrapping in
 * DECSET 2004 bracketed paste markers when the terminal has bracketed paste enabled.
 */
export function formatBracketedPastePayload(rawText, bracketedPasteMode = false) {
  const clean = sanitizePasteText(rawText).replace(/\r\n|\n/g, '\r');
  if (!clean) return '';
  return bracketedPasteMode ? `\x1b[200~${clean}\x1b[201~` : clean;
}

/**
 * Maps a viewport client coordinate `(clientX, clientY)` onto a 1-based terminal
 * cell `(col, row)` and screen-relative pixel coordinate `(pxX, pxY)`.
 */
export function clientPointToTerminalCell({ clientX, clientY, screenRect, cols, rows }) {
  const safeCols = Math.max(1, Math.floor(Number(cols) || 80));
  const safeRows = Math.max(1, Math.floor(Number(rows) || 24));
  if (!screenRect || screenRect.width <= 0 || screenRect.height <= 0) {
    return { col: 1, row: 1, pxX: 0, pxY: 0 };
  }
  const relX = Math.max(0, Math.min(screenRect.width - 1, Number(clientX) - screenRect.left));
  const relY = Math.max(0, Math.min(screenRect.height - 1, Number(clientY) - screenRect.top));
  const cellW = screenRect.width / safeCols;
  const cellH = screenRect.height / safeRows;
  const col = Math.max(1, Math.min(safeCols, Math.floor(relX / Math.max(1, cellW)) + 1));
  const row = Math.max(1, Math.min(safeRows, Math.floor(relY / Math.max(1, cellH)) + 1));
  return {
    col,
    row,
    pxX: Math.round(relX),
    pxY: Math.round(relY),
  };
}

/**
 * Encodes terminal wheel/scroll input sequences for touch-drag vertical scrolling:
 * - Mouse tracking active (`x10`/`vt200`/`drag`/`any`): SGR 1006, SGR_PIXELS 1016, or legacy X10/VT200
 * - Alternate screen without mouse tracking (e.g. `less`/`man`): arrow keys (`\x1bOA`/`\x1b[A`)
 * - Normal buffer without mouse tracking: returns `''` so caller scrolls local `.xterm-viewport`
 */
export function encodeMouseWheelSequence({
  direction = 'up',
  col = 1,
  row = 1,
  pxX = 0,
  pxY = 0,
  mouseTrackingMode = 'none',
  mouseEncoding = 'SGR',
  isAlternateBuffer = false,
  applicationCursorKeysMode = false,
  steps = 1,
} = {}) {
  const clampedSteps = Math.max(0, Math.min(12, Math.floor(Number(steps) || 0)));
  if (clampedSteps <= 0) return '';

  const isUp = direction === 'up';
  const mouseActive = Boolean(mouseTrackingMode && mouseTrackingMode !== 'none');

  if (mouseActive) {
    const code = isUp ? 64 : 65;
    let unit = '';
    if (mouseEncoding === 'SGR_PIXELS') {
      const x = Math.max(0, Math.round(Number(pxX) || 0));
      const y = Math.max(0, Math.round(Number(pxY) || 0));
      unit = `\x1b[<${code};${x};${y}M`;
    } else if (mouseEncoding === 'DEFAULT') {
      const c = Math.max(1, Math.min(223, Math.round(Number(col) || 1)));
      const r = Math.max(1, Math.min(223, Math.round(Number(row) || 1)));
      unit = `\x1b[M${String.fromCharCode(32 + code, 32 + c, 32 + r)}`;
    } else {
      // SGR 1006 extended mouse mode (tmux + agy default)
      const c = Math.max(1, Math.round(Number(col) || 1));
      const r = Math.max(1, Math.round(Number(row) || 1));
      unit = `\x1b[<${code};${c};${r}M`;
    }
    return unit.repeat(clampedSteps);
  }

  if (isAlternateBuffer) {
    const unit = isUp
      ? (applicationCursorKeysMode ? '\x1bOA' : '\x1b[A')
      : (applicationCursorKeysMode ? '\x1bOB' : '\x1b[B');
    return unit.repeat(clampedSteps);
  }

  return '';
}
