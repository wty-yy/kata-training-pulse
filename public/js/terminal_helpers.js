// ============================================================================
// Pure Terminal Interaction Helpers (Shared by Browser UI & Node Unit Tests)
// Mobile & desktop terminal input, selection, typography, theme & scroll helpers:
// - Sticky Ctrl/Alt/Shift modifiers & VT/ANSI special key encoding
// - Two-tier atomic bracketed paste classifier & marker sanitizer
// - SGR / SGR_PIXELS / X10 / Alt-Screen wheel encoding for mobile touch scroll
// - Xterm buffer cell selection, teardrop handle geometry & isWrapped unwrapping
// - Font size clamping/parsing, EAW-safe font stack, Dark/Light themes, image MIME checks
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
export const MIN_TERMINAL_FONT_SIZE = 6;
export const MAX_TERMINAL_FONT_SIZE = 28;

export const DIRECT_IMAGE_MAX_BYTES = Math.floor(2.5 * 1024 * 1024);
export const MAX_UPLOAD_IMAGE_BYTES = 24 * 1024 * 1024;

// Keep symbol-complete 1-cell monospace fallbacks strictly BEFORE CJK fonts so
// East-Asian-Ambiguous 1-cell terminal glyphs (≥, ≤, ≠, ±, ×, ÷, ·, …, —, –, •,
// box drawing, Braille spinners) never fall into 2-cell CJK glyphs in xterm.js.
export const TERMINAL_FONT_FAMILY =
  "'CaskaydiaCove Nerd Font Mono', 'CaskaydiaCove NFM', 'CaskaydiaCove Nerd Font', 'JetBrains Mono', 'Fira Code', 'Cascadia Mono', 'Cascadia Code', ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Monaco, 'DejaVu Sans Mono', 'Liberation Mono', Consolas, 'Ubuntu Mono', 'Roboto Mono', 'Droid Sans Mono', 'Noto Sans Mono', 'Courier New', 'TP Terminal Symbols', 'Noto Sans Mono CJK SC', 'Sarasa Mono SC', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', monospace";

export const DARK_TERMINAL_THEME = Object.freeze({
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
});

export const LIGHT_TERMINAL_THEME = Object.freeze({
  background: '#FBFCFE',
  foreground: '#0F172A',
  cursor: '#2563EB',
  cursorAccent: '#FBFCFE',
  selectionBackground: 'rgba(37, 99, 235, 0.22)',
  selectionForeground: '#0F172A',
  black: '#0F172A',
  red: '#DC2626',
  green: '#059669',
  yellow: '#B45309',
  blue: '#2563EB',
  magenta: '#7C3AED',
  cyan: '#0891B2',
  white: '#475569',
  brightBlack: '#64748B',
  brightRed: '#E11D48',
  brightGreen: '#16A34A',
  brightYellow: '#CA8A04',
  brightBlue: '#1D4ED8',
  brightMagenta: '#9333EA',
  brightCyan: '#0E7490',
  brightWhite: '#334155',
});

export function getTerminalTheme(mode = 'dark') {
  return mode === 'light' ? { ...LIGHT_TERMINAL_THEME } : { ...DARK_TERMINAL_THEME };
}

// ============================================================================
// Font Size Helpers
// ============================================================================

export function getDefaultTerminalFontSize(isMobile = false) {
  return isMobile ? DEFAULT_MOBILE_FONT_SIZE : DEFAULT_DESKTOP_FONT_SIZE;
}

export function clampTerminalFontSize(size, fallback = DEFAULT_DESKTOP_FONT_SIZE) {
  const n = Number(size);
  if (!Number.isFinite(n)) return fallback;
  const stepped = Math.round(n * 2) / 2;
  return Math.max(MIN_TERMINAL_FONT_SIZE, Math.min(MAX_TERMINAL_FONT_SIZE, stepped));
}

export function formatFontSizeLabel(size) {
  const n = Number(size);
  if (!Number.isFinite(n)) return String(DEFAULT_DESKTOP_FONT_SIZE);
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '');
}

export function parseTerminalFontSizeInput(raw, fallback = DEFAULT_DESKTOP_FONT_SIZE) {
  const trimmed = String(raw ?? '')
    .trim()
    .replace(/\s*px$/i, '')
    .trim();
  if (!trimmed || /^(?:auto|自动|适配|默认|reset|0)$/i.test(trimmed)) {
    return { kind: 'reset' };
  }
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return { kind: 'invalid' };
  }
  const parsed = Number.parseFloat(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { kind: 'invalid' };
  }
  return { kind: 'size', value: clampTerminalFontSize(parsed, fallback) };
}

// ============================================================================
// Sticky Modifiers & Special Key Encoding
// ============================================================================

export const EMPTY_TERMINAL_MODIFIERS = Object.freeze({
  ctrl: false,
  alt: false,
  shift: false,
});

export function hasActiveModifiers(mods) {
  return Boolean(mods && (mods.ctrl || mods.alt || mods.shift));
}

export function toggleTerminalModifier(mods, mod) {
  const base = mods || EMPTY_TERMINAL_MODIFIERS;
  if (mod !== 'ctrl' && mod !== 'alt' && mod !== 'shift') {
    return { ctrl: Boolean(base.ctrl), alt: Boolean(base.alt), shift: Boolean(base.shift) };
  }
  return {
    ctrl: Boolean(base.ctrl),
    alt: Boolean(base.alt),
    shift: Boolean(base.shift),
    [mod]: !base[mod],
  };
}

export function clearTerminalModifiers() {
  return { ctrl: false, alt: false, shift: false };
}

export function formatActiveModifiersLabel(mods) {
  if (!mods) return '';
  const parts = [];
  if (mods.ctrl) parts.push('Ctrl');
  if (mods.alt) parts.push('Alt');
  if (mods.shift) parts.push('Shift');
  return parts.join('+');
}

const ARROW_LETTER_MAP = {
  up: 'A',
  down: 'B',
  right: 'C',
  left: 'D',
};

const LETTER_TO_ARROW_KEY = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
};

const ARROW_ESCAPE_RE = /^\x1b(?:\[|O)([ABCD])$/;

const SHIFT_SYMBOL_MAP = {
  '1': '!',
  '2': '@',
  '3': '#',
  '4': '$',
  '5': '%',
  '6': '^',
  '7': '&',
  '8': '*',
  '9': '(',
  '0': ')',
  '-': '_',
  '=': '+',
  '[': '{',
  ']': '}',
  '\\': '|',
  ';': ':',
  "'": '"',
  ',': '<',
  '.': '>',
  '/': '?',
  '`': '~',
};

function toCtrlChar(ch) {
  const code = ch.charCodeAt(0);
  if (code >= 0x41 && code <= 0x5a) {
    return String.fromCharCode(code - 64);
  }
  if (code >= 0x61 && code <= 0x7a) {
    return String.fromCharCode(code - 96);
  }
  switch (ch) {
    case ' ':
    case '@':
      return '\x00';
    case '[':
      return '\x1b';
    case '\\':
      return '\x1c';
    case ']':
      return '\x1d';
    case '^':
      return '\x1e';
    case '_':
    case '/':
      return '\x1f';
    case '?':
      return '\x7f';
    default:
      return null;
  }
}

function applyShiftToAsciiChar(ch) {
  const code = ch.charCodeAt(0);
  if (code >= 0x61 && code <= 0x7a) {
    return { char: ch.toUpperCase(), applicable: true };
  }
  if (code >= 0x41 && code <= 0x5a) {
    return { char: ch, applicable: true };
  }
  if (Object.prototype.hasOwnProperty.call(SHIFT_SYMBOL_MAP, ch)) {
    return { char: SHIFT_SYMBOL_MAP[ch], applicable: true };
  }
  if (code >= 0x20 && code <= 0x7e) {
    return { char: ch, applicable: true };
  }
  return { char: ch, applicable: false };
}

function applyModifiersToSingleChar(ch, mods) {
  if (ch === '\t') {
    if (mods.shift && !mods.ctrl) {
      return { data: mods.alt ? '\x1b\x1b[Z' : '\x1b[Z', consumed: true };
    }
    if (mods.alt) {
      return { data: '\x1b\t', consumed: true };
    }
    return { data: '\t', consumed: true };
  }

  if (ch === '\x1b') {
    return { data: mods.alt ? '\x1b\x1b' : '\x1b', consumed: true };
  }

  if (ch === '\r' || ch === '\n') {
    return { data: mods.alt ? `\x1b${ch}` : ch, consumed: true };
  }

  if (mods.ctrl) {
    const ctrlChar = toCtrlChar(ch);
    if (ctrlChar !== null) {
      return {
        data: mods.alt ? `\x1b${ctrlChar}` : ctrlChar,
        consumed: true,
      };
    }
    if (mods.alt) {
      const shifted = mods.shift ? applyShiftToAsciiChar(ch).char : ch;
      return { data: `\x1b${shifted}`, consumed: true };
    }
    return { data: ch, consumed: false };
  }

  if (mods.shift) {
    const { char: shifted, applicable } = applyShiftToAsciiChar(ch);
    if (mods.alt) {
      return { data: `\x1b${shifted}`, consumed: true };
    }
    if (applicable) {
      return { data: shifted, consumed: true };
    }
    return { data: ch, consumed: false };
  }

  if (mods.alt) {
    return { data: `\x1b${ch}`, consumed: true };
  }

  return { data: ch, consumed: false };
}

const MAX_MODIFIABLE_BURST_LENGTH = 4;

/**
 * Applies armed one-shot terminal modifiers (`Ctrl`, `Alt`, `Shift`) to outgoing
 * terminal input data (from xterm `onData`, mobile soft keyboard, or WeChat composer).
 */
export function applyModifiersToData(data, mods) {
  if (typeof data !== 'string' || !data || !hasActiveModifiers(mods)) {
    return { data: data ?? '', consumed: false };
  }

  if (data.length === 1) {
    return applyModifiersToSingleChar(data, mods);
  }

  const arrowMatch = ARROW_ESCAPE_RE.exec(data);
  if (arrowMatch) {
    const arrowKey = LETTER_TO_ARROW_KEY[arrowMatch[1]];
    return {
      data: encodeSpecialKey(arrowKey, mods),
      consumed: true,
    };
  }

  // Never mangle other escape sequences (including bracketed paste \x1b[200~...)
  if (data.startsWith('\x1b')) {
    return { data, consumed: false };
  }

  // Never mangle pasted/multi-line/multi-word/long text
  if (data.length > MAX_MODIFIABLE_BURST_LENGTH || /\s/.test(data)) {
    return { data, consumed: false };
  }

  // Only apply first-char chord on printable ASCII bursts (never split surrogate pairs or CJK)
  const firstCode = data.charCodeAt(0);
  if (firstCode < 0x20 || firstCode > 0x7e) {
    return { data, consumed: false };
  }

  const first = applyModifiersToSingleChar(data[0], mods);
  if (!first.consumed) {
    return { data, consumed: false };
  }
  return {
    data: first.data + data.slice(1),
    consumed: true,
  };
}

/**
 * Encodes a special mobile keybar action into its ANSI/VT terminal byte sequence.
 */
export function encodeSpecialKey(key, mods = undefined, appCursorKeys = false) {
  switch (key) {
    case 'esc':
      return '\x1b';
    case 'ctrl_c':
      return '\x03';
    case 'alt_m':
      return '\x1bm';
    case 'tab':
      if (mods?.shift) {
        return mods.alt ? '\x1b\x1b[Z' : '\x1b[Z';
      }
      if (mods?.alt) {
        return '\x1b\t';
      }
      return '\t';
    case 'up':
    case 'down':
    case 'left':
    case 'right': {
      const dir = ARROW_LETTER_MAP[key];
      const modParam =
        1 +
        (mods?.shift ? 1 : 0) +
        (mods?.alt ? 2 : 0) +
        (mods?.ctrl ? 4 : 0);
      if (modParam > 1) {
        return `\x1b[1;${modParam}${dir}`;
      }
      return `${appCursorKeys ? '\x1bO' : '\x1b['}${dir}`;
    }
    default:
      return '';
  }
}

// ============================================================================
// Paste Classification & Bracketed Paste Formatting
// ============================================================================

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

  if (CONTROL_OR_ANSI_RE.test(text)) {
    return false;
  }

  if (opts && opts.allowBareLineBreak) {
    if (text.includes('\n') || text.includes('\r')) {
      return true;
    }
  } else {
    if (text.includes('\n') && text.length > 1) {
      return true;
    }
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
 * DECSET 2004 bracketed paste markers when `bracketedPasteMode` is true.
 */
export function formatBracketedPastePayload(rawText, bracketedPasteMode = false) {
  const clean = sanitizePasteText(rawText).replace(/\r\n|\n/g, '\r');
  if (!clean) return '';
  return bracketedPasteMode ? `\x1b[200~${clean}\x1b[201~` : clean;
}

// ============================================================================
// Coordinate Mapping & Mouse Wheel Encoding
// ============================================================================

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

// ============================================================================
// Xterm Buffer Cell Selection, Teardrop Handle Math & isWrapped Unwrapping
// ============================================================================

const ASCII_TOKEN_CHAR_RE = /[A-Za-z0-9_./:@~%+=-]/;
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const PURE_DIVIDER_CHAR_RE = /^[\s┌┐└┘├┤┬┴┼╭╮╯╰╔╗╚╝╠╣╦╩╬╞╡╪╧╤╟╢╫═━─┄┅┈┉\-–—_=~·•]+$/;
const DIVIDER_RULE_CHAR_RE = /[─━═┄┅┈┉\-–—_=~·•]/g;

export function isTerminalDividerLine(text) {
  const trimmed = String(text || '').trim();
  if (trimmed.length < 6) return false;
  if (!PURE_DIVIDER_CHAR_RE.test(trimmed)) return false;
  const matches = trimmed.match(DIVIDER_RULE_CHAR_RE);
  return Boolean(matches && matches.length >= 6);
}

export function compareTerminalCells(a, b) {
  if (a.row !== b.row) return a.row - b.row;
  return a.col - b.col;
}

/**
 * Computes normalized xterm `term.select(startCol, startRow, length)` arguments
 * from two arbitrary (possibly reversed) 0-based buffer cell endpoints (inclusive).
 */
export function computeXtermSelectionRange(anchor, focus, cols) {
  const safeCols = Math.max(1, Math.floor(Number(cols) || 80));
  const clampCell = (c) => ({
    row: Math.max(0, Math.floor(Number(c?.row) || 0)),
    col: Math.max(0, Math.min(safeCols - 1, Math.floor(Number(c?.col) || 0))),
  });
  const a = clampCell(anchor);
  const b = clampCell(focus);
  const [start, end] = compareTerminalCells(a, b) <= 0 ? [a, b] : [b, a];
  const length = Math.max(1, (end.row - start.row) * safeCols + (end.col - start.col) + 1);
  return {
    startCol: start.col,
    startRow: start.row,
    length,
    start,
    end,
  };
}

function getBufferCellChar(bufLine, col) {
  if (!bufLine || typeof bufLine.getCell !== 'function') return { ch: '', width: 1 };
  const cell = bufLine.getCell(col);
  if (!cell) return { ch: '', width: 1 };
  return {
    ch: (typeof cell.getChars === 'function' ? cell.getChars() : cell.chars) || '',
    width: typeof cell.getWidth === 'function' ? cell.getWidth() : (cell.width ?? 1),
  };
}

export function snapColToCharStart(bufLine, col, cols) {
  const safeCols = Math.max(1, Math.floor(Number(cols) || 80));
  const clamped = Math.max(0, Math.min(safeCols - 1, Math.floor(Number(col) || 0)));
  if (!bufLine) return clamped;
  const { width } = getBufferCellChar(bufLine, clamped);
  if (width === 0 && clamped > 0) return clamped - 1;
  return clamped;
}

export function snapColToCharEnd(bufLine, col, cols) {
  const safeCols = Math.max(1, Math.floor(Number(cols) || 80));
  const clamped = Math.max(0, Math.min(safeCols - 1, Math.floor(Number(col) || 0)));
  if (!bufLine) return clamped;
  const { width } = getBufferCellChar(bufLine, clamped);
  if (width === 2 && clamped + 1 < safeCols) return clamped + 1;
  return clamped;
}

function classifyCellChar(ch) {
  if (!ch || /^\s+$/.test(ch)) return 'space';
  if (ASCII_TOKEN_CHAR_RE.test(ch)) return 'ascii';
  if (CJK_CHAR_RE.test(ch)) return 'cjk';
  return 'other';
}

/**
 * Finds natural word/path/CJK column bounds `[startCol, endCol]` (inclusive) on a buffer line.
 * Returns `null` when the line contains only whitespace around `col`.
 */
export function findWordBoundsInBufferLine(bufLine, col, cols) {
  const safeCols = Math.max(1, Math.floor(Number(cols) || 80));
  if (!bufLine) return null;

  let pivot = snapColToCharStart(bufLine, col, safeCols);
  let pivotInfo = getBufferCellChar(bufLine, pivot);
  let kind = classifyCellChar(pivotInfo.ch);

  if (kind === 'space') {
    let found = -1;
    for (let d = 1; d <= 8; d += 1) {
      if (pivot - d >= 0) {
        const c = snapColToCharStart(bufLine, pivot - d, safeCols);
        if (classifyCellChar(getBufferCellChar(bufLine, c).ch) !== 'space') {
          found = c;
          break;
        }
      }
      if (pivot + d < safeCols) {
        const c = snapColToCharStart(bufLine, pivot + d, safeCols);
        if (classifyCellChar(getBufferCellChar(bufLine, c).ch) !== 'space') {
          found = c;
          break;
        }
      }
    }
    if (found === -1) return null;
    pivot = found;
    pivotInfo = getBufferCellChar(bufLine, pivot);
    kind = classifyCellChar(pivotInfo.ch);
  }

  let startCol = pivot;
  let endCol = snapColToCharEnd(bufLine, pivot, safeCols);
  const maxSpanCols = kind === 'cjk' ? 12 : safeCols;

  let cur = startCol - 1;
  while (cur >= 0 && pivot - cur <= maxSpanCols) {
    const cStart = snapColToCharStart(bufLine, cur, safeCols);
    const info = getBufferCellChar(bufLine, cStart);
    if (classifyCellChar(info.ch) !== kind) break;
    startCol = cStart;
    cur = cStart - 1;
  }

  cur = endCol + 1;
  while (cur < safeCols && cur - pivot <= maxSpanCols) {
    const info = getBufferCellChar(bufLine, cur);
    if (info.width === 0) {
      cur += 1;
      continue;
    }
    if (classifyCellChar(info.ch) !== kind) break;
    endCol = snapColToCharEnd(bufLine, cur, safeCols);
    cur = endCol + 1;
  }

  return { startCol, endCol };
}

/**
 * Finds the full logical line endpoints (joining `line.isWrapped` continuations and trimming
 * leading/trailing whitespace cells) around `row` in an xterm buffer.
 */
export function findLogicalLineBounds(buffer, row, cols) {
  const safeCols = Math.max(1, Math.floor(Number(cols) || 80));
  if (!buffer || buffer.length <= 0) return null;
  let safeRow = Math.max(0, Math.min(buffer.length - 1, Math.floor(Number(row) || 0)));

  const rowHasText = (r) => {
    const ln = buffer.getLine(r);
    if (!ln || typeof ln.translateToString !== 'function') return false;
    const txt = ln.translateToString(true);
    return txt.trim().length > 0 && !isTerminalDividerLine(txt);
  };

  if (!rowHasText(safeRow)) {
    for (let d = 1; d < 24; d += 1) {
      if (safeRow - d >= 0 && rowHasText(safeRow - d)) {
        safeRow -= d;
        break;
      }
      if (safeRow + d < buffer.length && rowHasText(safeRow + d)) {
        safeRow += d;
        break;
      }
    }
  }

  let firstRow = safeRow;
  while (firstRow > 0 && Boolean(buffer.getLine(firstRow)?.isWrapped)) {
    firstRow -= 1;
  }
  let lastRow = safeRow;
  while (lastRow + 1 < buffer.length && Boolean(buffer.getLine(lastRow + 1)?.isWrapped)) {
    lastRow += 1;
  }

  const firstLine = buffer.getLine(firstRow);
  const lastLine = buffer.getLine(lastRow);

  let startCol = 0;
  if (firstLine && typeof firstLine.getCell === 'function') {
    for (let c = 0; c < safeCols; c += 1) {
      const info = getBufferCellChar(firstLine, c);
      if (info.width > 0 && info.ch && !/^\s+$/.test(info.ch)) {
        startCol = c;
        break;
      }
    }
  }

  let endCol = safeCols - 1;
  if (lastLine && typeof lastLine.getCell === 'function') {
    let foundLast = -1;
    for (let c = safeCols - 1; c >= 0; c -= 1) {
      const info = getBufferCellChar(lastLine, c);
      if (info.width === 0) continue;
      if (info.ch && !/^\s+$/.test(info.ch)) {
        foundLast = snapColToCharEnd(lastLine, c, safeCols);
        break;
      }
    }
    endCol = foundLast >= 0 ? foundLast : safeCols - 1;
  }

  if (firstRow === lastRow && endCol < startCol) return null;
  return {
    start: { row: firstRow, col: startCol },
    end: { row: lastRow, col: endCol },
  };
}

/**
 * Pure pixel calculation for start/end teardrop drag handles relative to the terminal wrapper.
 */
export function computeSelectionHandleGeometry({
  screenRect,
  wrapRect,
  cols,
  rows,
  viewportY = 0,
  endpoints,
}) {
  if (
    !screenRect ||
    !wrapRect ||
    !endpoints ||
    screenRect.width <= 0 ||
    screenRect.height <= 0 ||
    wrapRect.width <= 0 ||
    wrapRect.height <= 0
  ) {
    return null;
  }
  const safeCols = Math.max(1, Math.floor(Number(cols) || 80));
  const safeRows = Math.max(1, Math.floor(Number(rows) || 24));
  const cellW = screenRect.width / safeCols;
  const cellH = screenRect.height / safeRows;
  const vpY = Number(viewportY) || 0;

  const startVpRow = endpoints.start.row - vpY;
  const endVpRow = endpoints.end.row - vpY;

  const startX = screenRect.left - wrapRect.left + endpoints.start.col * cellW;
  const rawStartY = screenRect.top - wrapRect.top + (startVpRow + 1) * cellH;
  const endX = screenRect.left - wrapRect.left + (endpoints.end.col + 1) * cellW;
  const rawEndY = screenRect.top - wrapRect.top + (endVpRow + 1) * cellH;

  const isVisible = (x, y, vpRow) =>
    vpRow >= 0 &&
    vpRow < safeRows &&
    x >= -12 &&
    x <= wrapRect.width + 12 &&
    y >= 0 &&
    y <= wrapRect.height + 24;

  const clampVisibleY = (y) =>
    y > wrapRect.height - 20 && y <= wrapRect.height + 24
      ? Math.max(4, wrapRect.height - 20)
      : y;

  return {
    start: {
      x: startX,
      y: clampVisibleY(rawStartY),
      visible: isVisible(startX, rawStartY, startVpRow),
    },
    end: {
      x: endX,
      y: clampVisibleY(rawEndY),
      visible: isVisible(endX, rawEndY, endVpRow),
    },
  };
}

/**
 * Extracts selected text from an xterm.js buffer while rejoining soft-wrapped rows
 * (`line.isWrapped === true`) without inserting spurious `\n` characters AND without
 * stripping genuine trailing spaces right before a soft-wrap boundary.
 */
export function extractUnwrappedSelectionText(buffer, selectionPos, fallbackText = '') {
  if (!buffer || buffer.length <= 0 || !selectionPos || !selectionPos.start || !selectionPos.end) {
    return String(fallbackText || '');
  }

  let startX = Math.max(0, Math.floor(Number(selectionPos.start.x) || 0));
  let startY = Math.max(0, Math.floor(Number(selectionPos.start.y) || 0));
  let endX = Math.max(0, Math.floor(Number(selectionPos.end.x) || 0));
  let endY = Math.max(0, Math.floor(Number(selectionPos.end.y) || 0));

  if (startY > endY || (startY === endY && startX > endX)) {
    [startX, endX] = [endX, startX];
    [startY, endY] = [endY, startY];
  }

  if (startY === endY && startX === endX) {
    return '';
  }

  // If selection ends at column 0 of a subsequent row, nothing on endY is selected
  if (endY > startY && endX === 0) {
    endY -= 1;
    endX = undefined;
  }

  const clampedStartY = Math.max(0, Math.min(buffer.length - 1, startY));
  const clampedEndY = Math.max(0, Math.min(buffer.length - 1, endY));
  if (clampedStartY > clampedEndY) {
    return String(fallbackText || '');
  }

  const lines = [];
  for (let y = clampedStartY; y <= clampedEndY; y += 1) {
    const line = buffer.getLine(y);
    if (!line || typeof line.translateToString !== 'function') continue;

    const isFirst = y === clampedStartY;
    const isLast = y === clampedEndY;
    const nextIsWrapped = y < clampedEndY && Boolean(buffer.getLine(y + 1)?.isWrapped);

    const colStart = isFirst ? startX : 0;
    const colEnd = isLast ? endX : undefined;
    // Preserve trailing space on rows whose continuation wraps onto the next row
    const trimRight = !nextIsWrapped;
    const chunk = line.translateToString(trimRight, colStart, colEnd).replace(/\u00a0/g, ' ');

    if (!isFirst && line.isWrapped && lines.length > 0) {
      lines[lines.length - 1] += chunk;
    } else {
      lines.push(chunk);
    }
  }

  return lines.join('\n');
}

// ============================================================================
// Image File Detection & MIME Normalization
// ============================================================================

const SUPPORTED_UPLOAD_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
]);

const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|heic|heif|avif|tiff?|svg)$/i;

/**
 * Checks whether a Blob/File-like object is an image, handling mobile browsers
 * that occasionally leave `file.type` empty when returning photos from pickers.
 */
export function isLikelyImageFile(file) {
  if (!file || typeof file !== 'object') return false;
  const mime = String(file.type || '').trim().toLowerCase();
  if (mime.startsWith('image/')) return true;
  if (typeof file.name === 'string') {
    return IMAGE_FILE_EXT_RE.test(file.name.trim());
  }
  return false;
}

/**
 * Normalizes a raw browser MIME string into a backend-supported MIME type when
 * natively compatible, or `null` when Canvas JPEG transcoding (HEIC/AVIF/etc.) is required.
 */
export function normalizeNativeImageMime(rawMime) {
  const lower = String(rawMime || '').trim().toLowerCase();
  if (lower === 'image/jpg' || lower === 'image/pjpeg') return 'image/jpeg';
  if (SUPPORTED_UPLOAD_IMAGE_MIMES.has(lower)) return lower;
  return null;
}
