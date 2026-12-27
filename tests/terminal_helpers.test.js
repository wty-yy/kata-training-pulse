import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_DESKTOP_FONT_SIZE,
  DEFAULT_MOBILE_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  TERMINAL_FONT_FAMILY,
  applyModifiersToData,
  clampTerminalFontSize,
  clearTerminalModifiers,
  clientPointToTerminalCell,
  compareTerminalCells,
  computeSelectionHandleGeometry,
  computeXtermSelectionRange,
  encodeMouseWheelSequence,
  encodeSpecialKey,
  extractUnwrappedSelectionText,
  findLogicalLineBounds,
  findWordBoundsInBufferLine,
  formatActiveModifiersLabel,
  formatBracketedPastePayload,
  formatFontSizeLabel,
  getDefaultTerminalFontSize,
  getTerminalTheme,
  hasActiveModifiers,
  isLikelyImageFile,
  isTerminalDividerLine,
  normalizeNativeImageMime,
  parseTerminalFontSizeInput,
  sanitizePasteText,
  shouldUseAtomicPaste,
  snapColToCharEnd,
  snapColToCharStart,
  toggleTerminalModifier,
} from '../public/js/terminal_helpers.js';

/** Helper to construct a mock xterm.js buffer line with cell widths (CJK=2, ASCII=1). */
function makeMockBufferLine(text, { cols = 20, isWrapped = false } = {}) {
  const cells = Array.from({ length: cols }, () => ({ ch: ' ', width: 1 }));
  let col = 0;
  for (const ch of text) {
    if (col >= cols) break;
    const isWide = /[\u3400-\u9fff\uf900-\ufaff]/.test(ch);
    const width = isWide ? 2 : 1;
    if (col + width > cols) break;
    cells[col] = { ch, width };
    if (width === 2) {
      cells[col + 1] = { ch: '', width: 0 };
    }
    col += width;
  }

  return {
    isWrapped,
    getCell(c) {
      const entry = cells[c];
      if (!entry) return null;
      return {
        getChars: () => entry.ch,
        getWidth: () => entry.width,
      };
    },
    translateToString(trimRight = true, startCol = 0, endCol = undefined) {
      const end = endCol === undefined ? cols : Math.min(cols, endCol);
      let out = '';
      for (let c = Math.max(0, startCol); c < end; c += 1) {
        const entry = cells[c];
        if (!entry || entry.width === 0) continue;
        out += entry.ch;
      }
      return trimRight ? out.replace(/\s+$/, '') : out;
    },
  };
}

function makeMockBuffer(lines) {
  return {
    length: lines.length,
    getLine(y) {
      return lines[y] ?? null;
    },
  };
}

test('encodeMouseWheelSequence emits SGR 1006, SGR_PIXELS, X10, and Alt-Screen sequences accurately', () => {
  assert.equal(
    encodeMouseWheelSequence({
      direction: 'up',
      col: 15,
      row: 8,
      mouseTrackingMode: 'any',
      mouseEncoding: 'SGR',
      steps: 2,
    }),
    '\x1b[<64;15;8M\x1b[<64;15;8M',
  );
  assert.equal(
    encodeMouseWheelSequence({
      direction: 'down',
      col: 15,
      row: 8,
      mouseTrackingMode: 'vt200',
      mouseEncoding: 'SGR',
      steps: 1,
    }),
    '\x1b[<65;15;8M',
  );

  assert.equal(
    encodeMouseWheelSequence({
      direction: 'up',
      pxX: 120.4,
      pxY: 240.6,
      mouseTrackingMode: 'any',
      mouseEncoding: 'SGR_PIXELS',
      steps: 1,
    }),
    '\x1b[<64;120;241M',
  );

  const x10Up = encodeMouseWheelSequence({
    direction: 'up',
    col: 10,
    row: 5,
    mouseTrackingMode: 'vt200',
    mouseEncoding: 'DEFAULT',
    steps: 1,
  });
  assert.equal(x10Up, `\x1b[M${String.fromCharCode(32 + 64, 32 + 10, 32 + 5)}`);

  assert.equal(
    encodeMouseWheelSequence({
      direction: 'up',
      mouseTrackingMode: 'none',
      isAlternateBuffer: true,
      applicationCursorKeysMode: false,
      steps: 2,
    }),
    '\x1b[A\x1b[A',
  );
  assert.equal(
    encodeMouseWheelSequence({
      direction: 'down',
      mouseTrackingMode: 'none',
      isAlternateBuffer: true,
      applicationCursorKeysMode: true,
      steps: 2,
    }),
    '\x1bOB\x1bOB',
  );

  assert.equal(
    encodeMouseWheelSequence({
      direction: 'up',
      mouseTrackingMode: 'none',
      isAlternateBuffer: false,
      steps: 3,
    }),
    '',
  );

  assert.equal(
    encodeMouseWheelSequence({
      direction: 'up',
      col: 1,
      row: 1,
      mouseTrackingMode: 'any',
      mouseEncoding: 'SGR',
      steps: 99,
    }),
    '\x1b[<64;1;1M'.repeat(12),
  );
  assert.equal(
    encodeMouseWheelSequence({
      direction: 'up',
      mouseTrackingMode: 'any',
      steps: 0,
    }),
    '',
  );
});

test('clientPointToTerminalCell maps screen coordinates into clamped 1-based terminal cells', () => {
  const rect = { left: 10, top: 20, width: 320, height: 240 };
  assert.deepEqual(
    clientPointToTerminalCell({ clientX: 10, clientY: 20, screenRect: rect, cols: 80, rows: 24 }),
    { col: 1, row: 1, pxX: 0, pxY: 0 },
  );
  assert.deepEqual(
    clientPointToTerminalCell({ clientX: 170, clientY: 140, screenRect: rect, cols: 80, rows: 24 }),
    { col: 41, row: 13, pxX: 160, pxY: 120 },
  );
  assert.deepEqual(
    clientPointToTerminalCell({ clientX: 999, clientY: 999, screenRect: rect, cols: 80, rows: 24 }),
    { col: 80, row: 24, pxX: 319, pxY: 239 },
  );
});

test('two-tier paste classifier, sanitizer, and bracketed paste formatter behave safely', () => {
  assert.equal(shouldUseAtomicPaste('a'), false);
  assert.equal(shouldUseAtomicPaste('你好世界'), false);
  assert.equal(shouldUseAtomicPaste('\r'), false);
  assert.equal(shouldUseAtomicPaste('ls -la\r'), false);
  assert.equal(shouldUseAtomicPaste('\x1b[<64;10;5M'), false);
  assert.equal(shouldUseAtomicPaste('\x1b[200~already wrapped\x1b[201~'), false);
  assert.equal(shouldUseAtomicPaste('\x7f'), false);
  assert.equal(shouldUseAtomicPaste('\x03'), false);

  assert.equal(shouldUseAtomicPaste('line1\nline2'), true);
  assert.equal(shouldUseAtomicPaste('line1\rline2'), true);
  assert.equal(shouldUseAtomicPaste('这是一段超过十二个中文字符的大段文字输入测试'), true);
  assert.equal(shouldUseAtomicPaste('a'.repeat(65)), true);

  assert.equal(sanitizePasteText('ok\x1b[201~evil\x1b[\x1b[200~200~end'), 'okevilend');

  assert.equal(
    formatBracketedPastePayload('hello\r\nworld\n!', true),
    '\x1b[200~hello\rworld\r!\x1b[201~',
  );
  assert.equal(
    formatBracketedPastePayload('hello\r\nworld\n!', false),
    'hello\rworld\r!',
  );
});

test('sticky modifiers toggle, clear, label formatting, and encodeSpecialKey work accurately', () => {
  let mods = clearTerminalModifiers();
  assert.equal(hasActiveModifiers(mods), false);
  assert.equal(formatActiveModifiersLabel(mods), '');

  mods = toggleTerminalModifier(mods, 'ctrl');
  assert.equal(hasActiveModifiers(mods), true);
  assert.equal(formatActiveModifiersLabel(mods), 'Ctrl');

  mods = toggleTerminalModifier(mods, 'alt');
  mods = toggleTerminalModifier(mods, 'shift');
  assert.equal(formatActiveModifiersLabel(mods), 'Ctrl+Alt+Shift');

  mods = toggleTerminalModifier(mods, 'alt');
  assert.equal(formatActiveModifiersLabel(mods), 'Ctrl+Shift');

  // Special keys
  assert.equal(encodeSpecialKey('esc'), '\x1b');
  assert.equal(encodeSpecialKey('ctrl_c'), '\x03');
  assert.equal(encodeSpecialKey('alt_m'), '\x1bm');
  assert.equal(encodeSpecialKey('tab'), '\t');
  assert.equal(encodeSpecialKey('tab', { ctrl: false, alt: false, shift: true }), '\x1b[Z');
  assert.equal(encodeSpecialKey('tab', { ctrl: false, alt: true, shift: false }), '\x1b\t');
  assert.equal(encodeSpecialKey('tab', { ctrl: false, alt: true, shift: true }), '\x1b\x1b[Z');

  // Arrows with and without appCursorKeys / modifiers
  assert.equal(encodeSpecialKey('up', undefined, false), '\x1b[A');
  assert.equal(encodeSpecialKey('down', undefined, true), '\x1bOB');
  assert.equal(encodeSpecialKey('left', { ctrl: true, alt: false, shift: false }), '\x1b[1;5D');
  assert.equal(encodeSpecialKey('right', { ctrl: false, alt: true, shift: true }), '\x1b[1;4C');
  assert.equal(encodeSpecialKey('up', { ctrl: true, alt: true, shift: true }), '\x1b[1;8A');
});

test('applyModifiersToData encodes chords while leaving pastes and non-ASCII untouched', () => {
  const ctrl = { ctrl: true, alt: false, shift: false };
  const alt = { ctrl: false, alt: true, shift: false };
  const shift = { ctrl: false, alt: false, shift: true };
  const ctrlAlt = { ctrl: true, alt: true, shift: false };

  // Single chars
  assert.deepEqual(applyModifiersToData('c', ctrl), { data: '\x03', consumed: true });
  assert.deepEqual(applyModifiersToData('A', ctrl), { data: '\x01', consumed: true });
  assert.deepEqual(applyModifiersToData('b', alt), { data: '\x1bb', consumed: true });
  assert.deepEqual(applyModifiersToData('x', ctrlAlt), { data: '\x1b\x18', consumed: true });
  assert.deepEqual(applyModifiersToData('a', shift), { data: 'A', consumed: true });
  assert.deepEqual(applyModifiersToData('1', shift), { data: '!', consumed: true });
  assert.deepEqual(applyModifiersToData('\t', shift), { data: '\x1b[Z', consumed: true });
  assert.deepEqual(applyModifiersToData('\r', alt), { data: '\x1b\r', consumed: true });

  // Arrow escape sequence upgrade
  assert.deepEqual(applyModifiersToData('\x1b[D', ctrl), { data: '\x1b[1;5D', consumed: true });
  assert.deepEqual(applyModifiersToData('\x1bOA', alt), { data: '\x1b[1;3A', consumed: true });

  // Short single-token ASCII burst (IME batching)
  assert.deepEqual(applyModifiersToData('ab', ctrl), { data: '\x01b', consumed: true });

  // Bracketed paste, long text, whitespace, and CJK must pass through untouched
  assert.deepEqual(applyModifiersToData('\x1b[200~hello\x1b[201~', ctrl), {
    data: '\x1b[200~hello\x1b[201~',
    consumed: false,
  });
  assert.deepEqual(applyModifiersToData('hello world', ctrl), {
    data: 'hello world',
    consumed: false,
  });
  assert.deepEqual(applyModifiersToData('abcdef', ctrl), {
    data: 'abcdef',
    consumed: false,
  });
  assert.deepEqual(applyModifiersToData('你好', shift), {
    data: '你好',
    consumed: false,
  });
});

test('xterm buffer cell selection, CJK boundary snapping, word/line bounds, and teardrop handle geometry', () => {
  assert.equal(compareTerminalCells({ row: 1, col: 2 }, { row: 1, col: 5 }) < 0, true);
  assert.equal(compareTerminalCells({ row: 2, col: 0 }, { row: 1, col: 9 }) > 0, true);

  // Forward & reversed selection ranges
  assert.deepEqual(computeXtermSelectionRange({ row: 2, col: 4 }, { row: 2, col: 9 }, 80), {
    startCol: 4,
    startRow: 2,
    length: 6,
    start: { row: 2, col: 4 },
    end: { row: 2, col: 9 },
  });
  assert.deepEqual(computeXtermSelectionRange({ row: 3, col: 2 }, { row: 1, col: 70 }, 80), {
    startCol: 70,
    startRow: 1,
    length: (3 - 1) * 80 + (2 - 70) + 1,
    start: { row: 1, col: 70 },
    end: { row: 3, col: 2 },
  });

  // CJK wide-cell snapping
  const cjkLine = makeMockBufferLine('hi 你好 ok', { cols: 20 });
  // 'h'(0) 'i'(1) ' '(2) '你'(3,4) '好'(5,6) ' '(7) 'o'(8) 'k'(9)
  assert.equal(snapColToCharStart(cjkLine, 4, 20), 3);
  assert.equal(snapColToCharEnd(cjkLine, 3, 20), 4);
  assert.deepEqual(findWordBoundsInBufferLine(cjkLine, 4, 20), { startCol: 3, endCol: 6 });
  assert.deepEqual(findWordBoundsInBufferLine(cjkLine, 8, 20), { startCol: 8, endCol: 9 });

  // Logical line joins wrapped rows and skips pure horizontal dividers
  const dividerLine = makeMockBufferLine('──────────────', { cols: 20 });
  assert.equal(isTerminalDividerLine('──────────────'), true);
  const buf = makeMockBuffer([
    dividerLine,
    makeMockBufferLine('  /home/yy/proj/file', { cols: 20, isWrapped: false }),
    makeMockBufferLine('_long_name.py       ', { cols: 20, isWrapped: true }),
    makeMockBufferLine('next line', { cols: 20, isWrapped: false }),
  ]);
  assert.deepEqual(findLogicalLineBounds(buf, 2, 20), {
    start: { row: 1, col: 2 },
    end: { row: 2, col: 12 },
  });

  // Teardrop handle pixel geometry
  const geom = computeSelectionHandleGeometry({
    screenRect: { left: 6, top: 4, width: 400, height: 240 },
    wrapRect: { left: 0, top: 0, width: 412, height: 248 },
    cols: 40,
    rows: 12,
    viewportY: 10,
    endpoints: { start: { row: 12, col: 5 }, end: { row: 13, col: 15 } },
  });
  // cellW = 10, cellH = 20
  assert.deepEqual(geom, {
    start: { x: 6 + 5 * 10, y: 4 + (2 + 1) * 20, visible: true },
    end: { x: 6 + (15 + 1) * 10, y: 4 + (3 + 1) * 20, visible: true },
  });

  // Bottom-row teardrop clamping keeps handle inside wrapper height
  const bottomGeom = computeSelectionHandleGeometry({
    screenRect: { left: 0, top: 0, width: 400, height: 240 },
    wrapRect: { left: 0, top: 0, width: 400, height: 240 },
    cols: 40,
    rows: 12,
    viewportY: 0,
    endpoints: { start: { row: 11, col: 0 }, end: { row: 11, col: 10 } },
  });
  assert.equal(bottomGeom.start.visible, true);
  assert.equal(bottomGeom.start.y, 220);

  // Scrolled above viewport -> hidden
  const offscreenGeom = computeSelectionHandleGeometry({
    screenRect: { left: 0, top: 0, width: 400, height: 240 },
    wrapRect: { left: 0, top: 0, width: 400, height: 240 },
    cols: 40,
    rows: 12,
    viewportY: 20,
    endpoints: { start: { row: 5, col: 0 }, end: { row: 6, col: 10 } },
  });
  assert.equal(offscreenGeom.start.visible, false);
  assert.equal(offscreenGeom.end.visible, false);
});

test('extractUnwrappedSelectionText rejoins line.isWrapped rows cleanly without spurious newlines', () => {
  const buf = makeMockBuffer([
    makeMockBufferLine('https://example.com/', { cols: 20, isWrapped: false }),
    makeMockBufferLine('very/long/path/with ', { cols: 20, isWrapped: true }),
    makeMockBufferLine('trailing-space-ok   ', { cols: 20, isWrapped: true }),
    makeMockBufferLine('second hard line    ', { cols: 20, isWrapped: false }),
  ]);

  // Across 3 soft-wrapped rows + 1 hard newline
  const text = extractUnwrappedSelectionText(buf, {
    start: { x: 0, y: 0 },
    end: { x: 16, y: 3 },
  });
  assert.equal(
    text,
    'https://example.com/very/long/path/with trailing-space-ok\nsecond hard line',
  );

  // Reversed endpoints normalize identically
  const reversed = extractUnwrappedSelectionText(buf, {
    start: { x: 16, y: 3 },
    end: { x: 0, y: 0 },
  });
  assert.equal(reversed, text);

  // Selection ending at col 0 of next row does not append empty newline
  const colZeroEnd = extractUnwrappedSelectionText(buf, {
    start: { x: 0, y: 0 },
    end: { x: 0, y: 1 },
  });
  assert.equal(colZeroEnd, 'https://example.com/');
});

test('font size clamping (6..28), defaults, label formatting, and parser', () => {
  assert.equal(MIN_TERMINAL_FONT_SIZE, 6);
  assert.equal(MAX_TERMINAL_FONT_SIZE, 28);
  assert.equal(DEFAULT_DESKTOP_FONT_SIZE, 13);
  assert.equal(DEFAULT_MOBILE_FONT_SIZE, 12);
  assert.equal(getDefaultTerminalFontSize(false), 13);
  assert.equal(getDefaultTerminalFontSize(true), 12);

  assert.equal(clampTerminalFontSize(4), 6);
  assert.equal(clampTerminalFontSize(30), 28);
  assert.equal(clampTerminalFontSize(14.6), 14.5);
  assert.equal(clampTerminalFontSize(14.8), 15);
  assert.equal(clampTerminalFontSize(Number.NaN, 12), 12);

  assert.equal(formatFontSizeLabel(13), '13');
  assert.equal(formatFontSizeLabel(12.5), '12.5');
  assert.equal(formatFontSizeLabel(12.0), '12');

  assert.deepEqual(parseTerminalFontSizeInput('14px'), { kind: 'size', value: 14 });
  assert.deepEqual(parseTerminalFontSizeInput(' 11.5 '), { kind: 'size', value: 11.5 });
  assert.deepEqual(parseTerminalFontSizeInput('3'), { kind: 'size', value: 6 });
  assert.deepEqual(parseTerminalFontSizeInput('99'), { kind: 'size', value: 28 });
  assert.deepEqual(parseTerminalFontSizeInput('auto'), { kind: 'reset' });
  assert.deepEqual(parseTerminalFontSizeInput('默认'), { kind: 'reset' });
  assert.deepEqual(parseTerminalFontSizeInput('0'), { kind: 'reset' });
  assert.deepEqual(parseTerminalFontSizeInput(''), { kind: 'reset' });
  assert.deepEqual(parseTerminalFontSizeInput('abc'), { kind: 'invalid' });
  assert.deepEqual(parseTerminalFontSizeInput('-5'), { kind: 'invalid' });
});

test('image file detection, MIME normalization, terminal themes, and EAW-safe font stack', () => {
  assert.equal(isLikelyImageFile({ type: 'image/png', name: 'shot.png' }), true);
  assert.equal(isLikelyImageFile({ type: 'image/heic', name: '' }), true);
  // Empty MIME from mobile photo pickers falls back to extension
  assert.equal(isLikelyImageFile({ type: '', name: 'IMG_2026.HEIC' }), true);
  assert.equal(isLikelyImageFile({ type: '', name: 'photo.jpg' }), true);
  assert.equal(isLikelyImageFile({ type: '', name: 'diagram.webp' }), true);
  assert.equal(isLikelyImageFile({ type: 'text/plain', name: 'notes.txt' }), false);
  assert.equal(isLikelyImageFile({ type: '', name: 'script.js' }), false);
  assert.equal(isLikelyImageFile(null), false);

  assert.equal(normalizeNativeImageMime('image/png'), 'image/png');
  assert.equal(normalizeNativeImageMime('image/jpg'), 'image/jpeg');
  assert.equal(normalizeNativeImageMime('IMAGE/PJPEG'), 'image/jpeg');
  assert.equal(normalizeNativeImageMime('image/webp'), 'image/webp');
  assert.equal(normalizeNativeImageMime('image/heic'), null);
  assert.equal(normalizeNativeImageMime('image/avif'), null);
  assert.equal(normalizeNativeImageMime(''), null);

  assert.equal(getTerminalTheme('dark').background, '#0D1117');
  assert.equal(getTerminalTheme('light').background, '#FBFCFE');
  assert.equal(getTerminalTheme().background, '#0D1117');

  // Monospace & TP Terminal Symbols must precede CJK fonts
  const monoIdx = TERMINAL_FONT_FAMILY.indexOf('DejaVu Sans Mono');
  const symIdx = TERMINAL_FONT_FAMILY.indexOf('TP Terminal Symbols');
  const cjkIdx = TERMINAL_FONT_FAMILY.indexOf('Noto Sans Mono CJK SC');
  assert.ok(monoIdx >= 0 && symIdx > monoIdx && cjkIdx > symIdx);
});
