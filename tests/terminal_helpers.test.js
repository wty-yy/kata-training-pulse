import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clampTerminalFontSize,
  clientPointToTerminalCell,
  encodeMouseWheelSequence,
  formatBracketedPastePayload,
  getDefaultTerminalFontSize,
  sanitizePasteText,
  shouldUseAtomicPaste,
} from '../public/js/terminal_helpers.js';

test('encodeMouseWheelSequence emits SGR 1006, SGR_PIXELS, X10, and Alt-Screen sequences accurately', () => {
  // SGR 1006 (tmux + agy default)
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

  // SGR_PIXELS (DECSET 1016)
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

  // Legacy X10 / VT200 without SGR 1006
  const x10Up = encodeMouseWheelSequence({
    direction: 'up',
    col: 10,
    row: 5,
    mouseTrackingMode: 'vt200',
    mouseEncoding: 'DEFAULT',
    steps: 1,
  });
  assert.equal(x10Up, `\x1b[M${String.fromCharCode(32 + 64, 32 + 10, 32 + 5)}`);

  // Alt-screen TUI without mouse tracking (e.g. less / man)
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

  // Normal buffer without mouse tracking -> returns empty string (caller scrolls local xterm-viewport)
  assert.equal(
    encodeMouseWheelSequence({
      direction: 'up',
      mouseTrackingMode: 'none',
      isAlternateBuffer: false,
      steps: 3,
    }),
    '',
  );

  // Steps clamping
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
  // Col width = 4, row height = 10 for 80x24
  assert.deepEqual(
    clientPointToTerminalCell({ clientX: 10, clientY: 20, screenRect: rect, cols: 80, rows: 24 }),
    { col: 1, row: 1, pxX: 0, pxY: 0 },
  );
  assert.deepEqual(
    clientPointToTerminalCell({ clientX: 170, clientY: 140, screenRect: rect, cols: 80, rows: 24 }),
    { col: 41, row: 13, pxX: 160, pxY: 120 },
  );
  // Clamps out-of-bounds points safely
  assert.deepEqual(
    clientPointToTerminalCell({ clientX: 999, clientY: 999, screenRect: rect, cols: 80, rows: 24 }),
    { col: 80, row: 24, pxX: 319, pxY: 239 },
  );
});

test('two-tier paste classifier, sanitizer, and bracketed paste formatter behave safely', () => {
  // Tier 1: short typing, Enter, control keys, ANSI/mouse sequences stay unwrapped
  assert.equal(shouldUseAtomicPaste('a'), false);
  assert.equal(shouldUseAtomicPaste('你好世界'), false);
  assert.equal(shouldUseAtomicPaste('\r'), false);
  assert.equal(shouldUseAtomicPaste('ls -la\r'), false);
  assert.equal(shouldUseAtomicPaste('\x1b[<64;10;5M'), false);
  assert.equal(shouldUseAtomicPaste('\x1b[200~already wrapped\x1b[201~'), false);
  assert.equal(shouldUseAtomicPaste('\x7f'), false);
  assert.equal(shouldUseAtomicPaste('\x03'), false);

  // Tier 2: multiline, >12 CJK chars, or >64 UTF-8 bytes trigger atomic paste
  assert.equal(shouldUseAtomicPaste('line1\nline2'), true);
  assert.equal(shouldUseAtomicPaste('line1\rline2'), true);
  assert.equal(shouldUseAtomicPaste('这是一段超过十二个中文字符的大段文字输入测试'), true);
  assert.equal(shouldUseAtomicPaste('a'.repeat(65)), true);

  // Sanitizer defeats nested bracketed-paste escape injection
  assert.equal(sanitizePasteText('ok\x1b[201~evil\x1b[\x1b[200~200~end'), 'okevilend');

  // Formatter normalizes CRLF/LF -> CR and respects bracketedPasteMode
  assert.equal(
    formatBracketedPastePayload('hello\r\nworld\n!', true),
    '\x1b[200~hello\rworld\r!\x1b[201~',
  );
  assert.equal(
    formatBracketedPastePayload('hello\r\nworld\n!', false),
    'hello\rworld\r!',
  );
});

test('font size clamping and mobile/desktop defaults', () => {
  assert.equal(getDefaultTerminalFontSize(false), 13);
  assert.equal(getDefaultTerminalFontSize(true), 12);
  assert.equal(clampTerminalFontSize(4), 8);
  assert.equal(clampTerminalFontSize(30), 22);
  assert.equal(clampTerminalFontSize(14.6), 15);
  assert.equal(clampTerminalFontSize(Number.NaN, 12), 12);
});
