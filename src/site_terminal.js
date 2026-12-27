// Embedded live interactive `agy` PTY WebSocket Terminal backend for Training Pulse.
// Zero npm dependencies: pure RFC 6455 WebSocket implementation + persistent local tmux session
// (`trainmon_site_ai`) bridged per client via `src/pty_bridge.py`.

import { execFile as nodeExecFile, execFileSync, spawn as nodeSpawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(nodeExecFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PTY_BRIDGE_PATH = path.join(__dirname, 'pty_bridge.py');
const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const CONV_ID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const PRESENCE_LOCK_RE = /\/presence\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.lock$/;
const CONV_ARG_RE = /(?:--conversation|--resume|-r)(?:=|\s+)([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/;
const MAX_WS_FRAME_BYTES = 4 * 1024 * 1024;
const PTY_COALESCE_INTERVAL_MS = 16;
const PTY_COALESCE_MAX_BYTES = 16384;

export const MAX_PASTE_IMAGE_BYTES = 24 * 1024 * 1024;
export const XCLIP_SAFE_MAX_BYTES = 3 * 1024 * 1024;
export const DEFAULT_PASTE_TMP_DIR = '/tmp/tp-paste';

const PASTE_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PASTE_FILE_RE = /^img-\d+-[0-9a-f]+\.[a-z0-9]+$/i;
const ALLOWED_IMAGE_MIME_TO_EXT = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
});

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * Validate and normalize an image MIME type for terminal image paste.
 * Accepts image/png, image/jpeg, image/jpg (-> image/jpeg), image/webp, image/gif, image/bmp.
 */
export function normalizeImageMimeType(mimeType) {
  const raw = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : '';
  const normalized = raw === 'image/jpg' ? 'image/jpeg' : raw;
  const ext = ALLOWED_IMAGE_MIME_TO_EXT[normalized];
  if (!ext) {
    throw createHttpError(
      400,
      `Unsupported image MIME type: ${raw || '(empty)'}. Allowed: image/png, image/jpeg, image/webp, image/gif, image/bmp`,
    );
  }
  return { mimeType: normalized, ext };
}

function runExecFile(execFileImpl, file, args, options = {}) {
  if (!execFileImpl || execFileImpl === nodeExecFile) {
    return execFileAsync(file, args, options);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    try {
      const ret = execFileImpl(file, args, options, (err, stdout, stderr) => {
        if (err) finishReject(err);
        else finishResolve({ stdout, stderr });
      });
      if (ret && typeof ret.then === 'function') {
        ret.then(finishResolve, finishReject);
      }
    } catch (err) {
      finishReject(err);
    }
  });
}

function runTmuxWithStdin(spawnImpl, args, stdinText, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl('tmux', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }

    let stderr = '';
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };

    const timer = setTimeout(() => {
      try {
        child.kill?.('SIGKILL');
      } catch {
        // ignore
      }
      finish(new Error(`tmux ${args[0] || 'command'} timed out`));
    }, timeoutMs);

    child.stderr?.on('data', (chunk) => {
      stderr += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code === 0) {
        finish(null);
      } else {
        finish(new Error(stderr.trim() || `tmux ${args[0] || 'command'} exited with code ${code}`));
      }
    });

    child.stdin?.on('error', () => {
      // Ignore EPIPE if tmux exits before consuming all stdin; close handler reports the exit code
    });
    child.stdin?.write(stdinText, 'utf8');
    child.stdin?.end();
  });
}

function probeXclipTargets(spawnImpl, expectedMime, { timeoutMs = 600, env } = {}) {
  return new Promise((resolve) => {
    try {
      const child = spawnImpl('xclip', ['-selection', 'clipboard', '-o', '-t', 'TARGETS'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env,
      });
      let out = '';
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => {
        try {
          child.kill?.('SIGKILL');
        } catch {
          // ignore
        }
        finish(false);
      }, timeoutMs);

      child.stdout?.on('data', (chunk) => {
        out += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      });
      child.on('error', () => finish(false));
      child.on('close', (code) => {
        const tokens = out.split(/[\r\n\s]+/).map((s) => s.trim()).filter(Boolean);
        finish(code === 0 && (tokens.includes(expectedMime) || out.includes(expectedMime)));
      });
    } catch {
      resolve(false);
    }
  });
}

async function pruneOldPasteFiles(dir, { nowMs = Date.now(), maxAgeMs = PASTE_TEMP_MAX_AGE_MS } = {}) {
  try {
    const entries = await fs.promises.readdir(dir);
    const cutoff = nowMs - maxAgeMs;
    await Promise.all(
      entries.map(async (name) => {
        if (!PASTE_FILE_RE.test(name)) return;
        const full = path.join(dir, name);
        try {
          const st = await fs.promises.lstat(full);
          if (st.isFile() && st.mtimeMs < cutoff) {
            await fs.promises.unlink(full);
          }
        } catch {
          // ignore transient races / permission errors
        }
      }),
    );
  } catch {
    // best-effort pruning must never fail pasteImage
  }
}

/**
 * Coalesce rapid PTY output chunks into fewer WebSocket binary frames
 * (flushing after `intervalMs` or immediately once `maxBytes` accumulate).
 * Exported as a pure utility for unit testing.
 */
export function createOutputCoalescer(
  onFlush,
  { intervalMs = PTY_COALESCE_INTERVAL_MS, maxBytes = PTY_COALESCE_MAX_BYTES } = {},
) {
  let chunks = [];
  let totalBytes = 0;
  let timer = null;
  let disposed = false;

  function flush() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (disposed || totalBytes === 0) {
      chunks = [];
      totalBytes = 0;
      return;
    }
    const payload = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
    chunks = [];
    totalBytes = 0;
    onFlush(payload);
  }

  function push(chunk) {
    if (disposed || !chunk || chunk.length === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    chunks.push(buf);
    totalBytes += buf.length;
    if (totalBytes >= maxBytes) {
      flush();
      return;
    }
    if (timer === null) {
      timer = setTimeout(flush, intervalMs);
      timer.unref?.();
    }
  }

  function dispose() {
    disposed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    chunks = [];
    totalBytes = 0;
  }

  return { push, flush, dispose };
}

function clampInt(val, lo, hi, fallback) {
  const n = Number.parseInt(String(val ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Compute RFC 6455 `Sec-WebSocket-Accept` handshake header value.
 * Exported as a pure function for unit testing.
 */
export function computeWsAcceptKey(secWebSocketKey) {
  return crypto
    .createHash('sha1')
    .update(`${String(secWebSocketKey ?? '').trim()}${WS_MAGIC_GUID}`)
    .digest('base64');
}

/**
 * Encode an unmasked server-to-client RFC 6455 WebSocket frame.
 * Defaults to text (`0x1`) for strings and binary (`0x2`) for Buffers/Uint8Arrays.
 * Exported as a pure function for unit testing.
 */
export function encodeWsFrame(payload, { opcode, fin = true } = {}) {
  const isBuf = Buffer.isBuffer(payload) || payload instanceof Uint8Array;
  const data = isBuf ? Buffer.from(payload) : Buffer.from(String(payload ?? ''), 'utf8');
  const op = typeof opcode === 'number' ? (opcode & 0x0f) : (isBuf ? 0x2 : 0x1);
  const firstByte = (fin ? 0x80 : 0x00) | op;

  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = firstByte;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, data]);
}

/**
 * Decode zero or more complete RFC 6455 WebSocket frames from `buffer`,
 * supporting masked/unmasked frames, 7/16/64-bit lengths, and partial TCP chunks.
 * Exported as a pure function for unit testing.
 *
 * @param {Buffer|Uint8Array} inputBuffer
 * @returns {{ frames: Array<{ fin: boolean, opcode: number, masked: boolean, payload: Buffer, text?: string }>, remaining: Buffer }}
 */
export function decodeWsFrames(inputBuffer) {
  const buf = Buffer.isBuffer(inputBuffer) ? inputBuffer : Buffer.from(inputBuffer || []);
  const frames = [];
  let offset = 0;

  while (offset + 2 <= buf.length) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let headerLen = 2;

    if (payloadLen === 126) {
      if (offset + 4 > buf.length) break;
      payloadLen = buf.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (payloadLen === 127) {
      if (offset + 10 > buf.length) break;
      const bigLen = buf.readBigUInt64BE(offset + 2);
      if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
        throw new Error(`WebSocket frame exceeds maximum allowed size (${bigLen})`);
      }
      payloadLen = Number(bigLen);
      headerLen = 10;
    }

    if (payloadLen > MAX_WS_FRAME_BYTES) {
      throw new Error(`WebSocket frame exceeds maximum allowed size (${payloadLen})`);
    }

    const maskLen = masked ? 4 : 0;
    const frameTotalLen = headerLen + maskLen + payloadLen;
    if (offset + frameTotalLen > buf.length) break;

    let payload;
    if (masked) {
      const maskStart = offset + headerLen;
      const dataStart = maskStart + 4;
      payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = buf[dataStart + i] ^ buf[maskStart + (i & 3)];
      }
    } else {
      const dataStart = offset + headerLen;
      payload = Buffer.from(buf.subarray(dataStart, dataStart + payloadLen));
    }

    const frame = { fin, opcode, masked, payload };
    if (opcode === 0x1) {
      frame.text = payload.toString('utf8');
    }
    frames.push(frame);
    offset += frameTotalLen;
  }

  return {
    frames,
    remaining: offset > 0 ? Buffer.from(buf.subarray(offset)) : buf,
  };
}

/**
 * Resolve absolute path to the local `agy` binary so tmux sessions always find it regardless of tmux server PATH.
 */
function resolveAgyBinary() {
  try {
    const found = execFileSync('which', ['agy'], { encoding: 'utf8', timeout: 2000 }).trim();
    if (found && fs.existsSync(found)) return found;
  } catch {
    // fallback checks below
  }
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'agy'),
    '/usr/local/bin/agy',
    '/usr/bin/agy',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'agy';
}

/**
 * Collect `rootPid` and all of its descendant PIDs from `/proc`.
 */
function getDescendantPids(rootPid) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  const childrenMap = new Map();
  try {
    for (const ent of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(ent)) continue;
      const pid = Number(ent);
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rp = stat.lastIndexOf(')');
        if (rp === -1) continue;
        const fields = stat.slice(rp + 2).trim().split(/\s+/);
        if (fields.length >= 2) {
          const ppid = Number(fields[1]);
          if (!childrenMap.has(ppid)) childrenMap.set(ppid, []);
          childrenMap.get(ppid).push(pid);
        }
      } catch {
        // ignore transient proc
      }
    }
  } catch {
    return [rootPid];
  }

  const stack = [rootPid];
  const seen = new Set();
  while (stack.length > 0 && seen.size < 128) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const ch of childrenMap.get(pid) || []) {
      if (!seen.has(ch)) stack.push(ch);
    }
  }
  return Array.from(seen);
}

/**
 * Check whether a PID is still alive (returns false on ESRCH or zombie state 'Z').
 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err && err.code === 'ESRCH') return false;
    // EPERM means process exists (owned by another user)
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rp = stat.lastIndexOf(')');
    if (rp !== -1) {
      const state = stat.slice(rp + 2).trim().split(/\s+/)[0];
      if (state === 'Z' || state === 'X') return false;
    }
  } catch {
    // Process exited between kill(0) and /proc read
    return false;
  }
  return true;
}

/**
 * Scan `/proc/<pid>/fd/*` for local processes currently holding `presence/<convId>.lock`.
 * Safely ignores permission/ENOENT errors and any PIDs in `excludePids`.
 * Exported as a pure utility for unit testing and lock diagnostics.
 */
export function findPidsHoldingConversationLock(convId, { excludePids = [] } = {}) {
  const cleanId = String(convId ?? '').trim();
  if (!cleanId) return [];
  const lockSuffix = `/presence/${cleanId}.lock`;
  const lockSuffixLower = lockSuffix.toLowerCase();
  const excluded = new Set(
    (Array.isArray(excludePids) ? excludePids : [])
      .map((p) => Number(p))
      .filter((p) => Number.isInteger(p) && p > 0),
  );

  const holders = [];
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return [];
  }

  for (const ent of entries) {
    if (!/^\d+$/.test(ent)) continue;
    const pid = Number(ent);
    if (excluded.has(pid)) continue;
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
        if (target.endsWith(lockSuffix) || target.toLowerCase().endsWith(lockSuffixLower)) {
          holders.push(pid);
          break;
        }
      } catch {
        // ignore transient / permission errors
      }
    }
  }

  return holders.sort((a, b) => a - b);
}

/**
 * Poll until all `oldPids` have exited AND none of them still hold `presence/<conversationId>.lock`,
 * sending `SIGTERM` to lingering `oldPids` after `sigtermAfterMs` (default 1500ms) and waiting a
 * brief 150ms kernel settle margin after exit so `flock` is fully released before relaunching `agy`.
 * Exported for unit testing.
 */
export async function waitForProcessAndLockRelease({
  oldPids = [],
  conversationId = null,
  timeoutMs = 4000,
  pollMs = 100,
  sigtermAfterMs = 1500,
  settleMs = 150,
} = {}) {
  const startMs = Date.now();
  const maxWait = Math.max(50, Number(timeoutMs) || 4000);
  const stepMs = Math.max(20, Number(pollMs) || 100);
  const deadline = startMs + maxWait;

  const trackedPids = Array.from(
    new Set(
      (Array.isArray(oldPids) ? oldPids : [])
        .map((p) => Number(p))
        .filter((p) => Number.isInteger(p) && p > 0 && p !== process.pid),
    ),
  );
  const trackedSet = new Set(trackedPids);
  const cleanConvId = conversationId ? String(conversationId).trim() : null;
  let sentSigterm = false;

  while (true) {
    const aliveOldPids = trackedPids.filter((pid) => isPidAlive(pid));
    const lockHolders = cleanConvId ? findPidsHoldingConversationLock(cleanConvId) : [];
    const dyingLockHolders = lockHolders.filter((pid) => trackedSet.has(pid));

    if (aliveOldPids.length === 0 && dyingLockHolders.length === 0) {
      if (trackedPids.length > 0 && settleMs > 0) {
        await sleep(Math.min(settleMs, Math.max(0, deadline - Date.now())));
      }
      const externalLockPids = cleanConvId
        ? findPidsHoldingConversationLock(cleanConvId, { excludePids: trackedPids })
        : [];
      return {
        released: true,
        timedOut: false,
        remainingOldPids: [],
        externalLockPids,
        durationMs: Math.max(0, Date.now() - startMs),
      };
    }

    const elapsed = Date.now() - startMs;
    if (sigtermAfterMs > 0 && !sentSigterm && aliveOldPids.length > 0 && elapsed >= sigtermAfterMs) {
      sentSigterm = true;
      for (const pid of aliveOldPids) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          // ignore
        }
      }
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const finalAlive = trackedPids.filter((pid) => isPidAlive(pid));
      const externalLockPids = cleanConvId
        ? findPidsHoldingConversationLock(cleanConvId, { excludePids: trackedPids })
        : [];
      return {
        released: finalAlive.length === 0,
        timedOut: true,
        remainingOldPids: finalAlive,
        externalLockPids,
        durationMs: Math.max(0, Date.now() - startMs),
      };
    }

    await sleep(Math.min(stepMs, remaining));
  }
}

/**
 * Inspect `/proc/<pid>/fd` (and descendant PIDs) locally to find an active `agy` `presence/<uuid>.lock`.
 */
function detectConvIdFromPid(rootPid) {
  const pids = getDescendantPids(rootPid);
  let argFallback = null;

  for (const pid of pids) {
    try {
      const fds = fs.readdirSync(`/proc/${pid}/fd`);
      for (const fd of fds) {
        try {
          const target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
          const m = target.match(PRESENCE_LOCK_RE);
          if (m) return m[1];
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }

    if (!argFallback) {
      try {
        const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`).toString('utf8').replace(/\0/g, ' ');
        const mc = cmdline.match(CONV_ARG_RE);
        if (mc) argFallback = mc[1];
      } catch {
        // ignore
      }
    }
  }

  return argFallback;
}

/**
 * Create the embedded live `agy` PTY WebSocket terminal manager.
 *
 * @param {object} [opts]
 * @param {string} [opts.workspaceDir]
 * @param {string} [opts.sessionName='trainmon_site_ai']
 * @param {Function} [opts.getSavedConversationId]
 * @param {Function} [opts.onConversationIdDetected]
 * @param {Function} [opts.execFile] - Optional injectable execFile for pasteImage testing
 * @param {Function} [opts.spawn] - Optional injectable spawn for pasteImage testing
 * @param {string} [opts.tmpDir] - Optional temp directory for pasted images
 * @param {string|null} [opts.display] - Optional X11 DISPLAY override for pasteImage testing
 * @param {Function} [opts.killProcessGroup] - Optional process-group killer override for testing
 */
export function createSiteTerminal({
  workspaceDir = process.cwd(),
  sessionName = process.env.TRAINING_PULSE_TMUX_SESSION || 'trainmon_site_ai',
  getSavedConversationId = null,
  onConversationIdDetected = null,
  execFile: defaultExecFile = nodeExecFile,
  spawn: defaultSpawn = nodeSpawn,
  tmpDir: defaultTmpDir = DEFAULT_PASTE_TMP_DIR,
  display: defaultDisplay = undefined,
  killProcessGroup: defaultKillProcessGroup = null,
} = {}) {
  const resolvedWorkspace = path.resolve(String(workspaceDir || process.cwd()));
  const cleanSession = String(sessionName || 'trainmon_site_ai').replace(/[^a-zA-Z0-9_-]/g, '') || 'trainmon_site_ai';
  const socketName = cleanSession;
  const exactTarget = `=${cleanSession}`;
  const agyBin = resolveAgyBinary();

  const clients = new Set(); // Set<{ socket, bridge, cleanup, sendText, sendBinary }>
  let lastDetectedConvId = null;
  let lastLockedElsewhere = false;
  let cleanedLegacyDefault = false;
  let lastXclipPgid = null;
  let lastXclipKillFn = null;

  const defaultKillPg = (pgid, signal = 'SIGTERM') => {
    process.kill(-pgid, signal);
  };

  const onProcessExit = () => {
    terminateTrackedXclip();
  };

  function trackXclipPgid(pgid, killFn) {
    lastXclipPgid = pgid;
    lastXclipKillFn = killFn;
    process.removeListener('exit', onProcessExit);
    process.once('exit', onProcessExit);
  }

  function terminateTrackedXclip(overrideKillFn = null) {
    process.removeListener('exit', onProcessExit);
    if (lastXclipPgid === null) return;
    const pgid = lastXclipPgid;
    const killFn = overrideKillFn || lastXclipKillFn || defaultKillProcessGroup || defaultKillPg;
    lastXclipPgid = null;
    lastXclipKillFn = null;
    try {
      killFn(pgid, 'SIGTERM');
    } catch {
      // Already exited when another clipboard owner replaced it
    }
  }

  function runTmuxSync(args, { allowError = false, withEmptyConfig = false, useDefaultServer = false } = {}) {
    const prefix = useDefaultServer
      ? []
      : (withEmptyConfig ? ['-L', socketName, '-f', '/dev/null'] : ['-L', socketName]);
    try {
      return execFileSync('tmux', [...prefix, ...args], {
        encoding: 'utf8',
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      if (allowError) return null;
      throw err;
    }
  }

  function cleanupLegacyDefaultSessionOnce() {
    if (cleanedLegacyDefault) return;
    cleanedLegacyDefault = true;
    // Remove any pre-migration session with our exact dedicated name on the default tmux server
    runTmuxSync(['kill-session', '-t', exactTarget], { allowError: true, useDefaultServer: true });
  }

  function collectSessionPidsSync() {
    const out = runTmuxSync(
      ['list-panes', '-t', exactTarget, '-F', '#{pane_pid}'],
      { allowError: true },
    );
    if (!out || !out.trim()) return [];
    const pids = new Set();
    for (const line of out.trim().split('\n')) {
      const p = Number(line.trim());
      if (Number.isInteger(p) && p > 0) {
        for (const d of getDescendantPids(p)) pids.add(d);
      }
    }
    return Array.from(pids);
  }

  function inspectPaneSync() {
    const out = runTmuxSync(
      ['list-panes', '-t', exactTarget, '-F', '#{pane_id}\t#{pane_pid}\t#{pane_current_command}\t#{pane_title}'],
      { allowError: true },
    );
    if (!out || !out.trim()) {
      return { exists: false, paneId: null, panePid: null, paneCommand: null, title: '' };
    }
    const firstLine = out.trim().split('\n')[0];
    const [paneId, panePidStr, paneCommand, title] = firstLine.split('\t');
    const panePid = /^\d+$/.test(panePidStr || '') ? Number(panePidStr) : null;
    return {
      exists: true,
      paneId: paneId || null,
      panePid,
      paneCommand: paneCommand || null,
      title: title || '',
    };
  }

  function isAgyCommand(cmd) {
    const c = String(cmd || '').trim().toLowerCase();
    return c === 'agy' || /^agy\d+$/.test(c);
  }

  function detectConversationId() {
    const info = inspectPaneSync();
    if (!info.exists) return null;
    let convId = info.panePid ? detectConvIdFromPid(info.panePid) : null;
    if (!convId && info.title) {
      const mt = info.title.match(CONV_ARG_RE);
      if (mt) convId = mt[1];
    }
    if (convId && CONV_ID_RE.test(convId)) {
      const changed = convId !== lastDetectedConvId;
      lastDetectedConvId = convId;
      if (changed) {
        try {
          onConversationIdDetected?.(convId);
        } catch {
          // ignore
        }
        broadcastMeta();
      }
      return convId;
    }
    return null;
  }

  function broadcastMeta() {
    const st = getStatus();
    const payload = JSON.stringify({
      type: 'meta',
      conversationId: st.conversationId,
      sessionName: st.sessionName,
      running: st.running,
      paneCommand: st.paneCommand,
      lockedElsewhere: st.lockedElsewhere,
    });
    for (const c of Array.from(clients)) {
      c.sendText(payload);
    }
  }

  function getStatus() {
    const info = inspectPaneSync();
    const running = Boolean(info.exists && isAgyCommand(info.paneCommand));
    let convId = null;
    if (running) {
      convId = (info.panePid ? detectConvIdFromPid(info.panePid) : null) || lastDetectedConvId;
      if (convId && CONV_ID_RE.test(convId) && convId !== lastDetectedConvId) {
        lastDetectedConvId = convId;
        try {
          onConversationIdDetected?.(convId);
        } catch {
          // ignore
        }
      }
    }
    return {
      running,
      sessionName: cleanSession,
      paneCommand: info.exists ? info.paneCommand : null,
      conversationId: convId || null,
      clients: clients.size,
      lockedElsewhere: Boolean(lastLockedElsewhere),
    };
  }

  function configureSessionOptions() {
    // Isolated socket `-L <socketName> -f /dev/null` has zero user ~/.tmux.conf / oh-my-tmux styling
    runTmuxSync(['set-option', '-g', 'status', 'off'], { allowError: true });
    runTmuxSync(['set-option', '-g', 'mouse', 'on'], { allowError: true });
    runTmuxSync(['set-option', '-g', 'history-limit', '10000'], { allowError: true });
    runTmuxSync(['set-option', '-g', 'window-size', 'latest'], { allowError: true });
    runTmuxSync(['set-window-option', '-g', 'window-size', 'latest'], { allowError: true });
    runTmuxSync(['set-option', '-s', 'escape-time', '10'], { allowError: true });
    runTmuxSync(['set-option', '-g', 'default-terminal', 'xterm-256color'], { allowError: true });
    runTmuxSync(['set-option', '-ga', 'terminal-overrides', ',xterm-256color:Tc'], { allowError: true });
  }

  async function ensureSession({ conversationId = null, cols = 100, rows = 36, forceFresh = false } = {}) {
    cleanupLegacyDefaultSessionOnce();
    const safeCols = clampInt(cols, 20, 500, 100);
    const safeRows = clampInt(rows, 8, 200, 36);
    const info = inspectPaneSync();

    if (info.exists && isAgyCommand(info.paneCommand) && !forceFresh) {
      configureSessionOptions();
      detectConversationId();
      return getStatus();
    }

    let targetConvId = null;
    if (!forceFresh) {
      const rawCandidate = conversationId || getSavedConversationId?.() || null;
      if (rawCandidate && CONV_ID_RE.test(String(rawCandidate).trim())) {
        targetConvId = String(rawCandidate).trim();
      }
    }

    // Only kill our dedicated session if it exists in an exited/non-agy state (or forceFresh)
    if (info.exists) {
      const oldPids = collectSessionPidsSync();
      const prevConvId = info.panePid ? detectConvIdFromPid(info.panePid) : null;
      runTmuxSync(['kill-session', '-t', exactTarget], { allowError: true });
      if (oldPids.length > 0) {
        await waitForProcessAndLockRelease({
          oldPids,
          conversationId: targetConvId || prevConvId,
          timeoutMs: 4000,
        });
      }
    }

    // Check if an external CLI window genuinely holds this conversation lock right before launching
    const externalLockPids = targetConvId ? findPidsHoldingConversationLock(targetConvId) : [];
    lastLockedElsewhere = externalLockPids.length > 0;
    lastDetectedConvId = targetConvId;

    const launchArgs = [
      'new-session', '-d',
      '-s', cleanSession,
      '-c', resolvedWorkspace,
      '-x', String(safeCols),
      '-y', String(safeRows),
      '--',
      agyBin,
    ];
    if (targetConvId) {
      launchArgs.push(`--conversation=${targetConvId}`);
    }

    runTmuxSync(launchArgs, { withEmptyConfig: true });
    configureSessionOptions();

    // Poll briefly (up to ~2.5s) for agy to open its presence/<uuid>.lock
    for (let i = 0; i < 10; i += 1) {
      const detected = detectConversationId();
      if (detected) break;
      await sleep(250);
    }

    // Background follow-up check at +5s in case agy initialized lazily
    const followUp = setTimeout(() => {
      detectConversationId();
    }, 5000);
    followUp.unref?.();

    return getStatus();
  }

  async function restartSession({ fresh = false, conversationId = null, cols = 100, rows = 36 } = {}) {
    const cleanConvId = (!fresh && conversationId && CONV_ID_RE.test(String(conversationId).trim()))
      ? String(conversationId).trim()
      : null;

    // Capture old pane + descendant agy PIDs BEFORE killing the tmux session
    const oldPids = collectSessionPidsSync();
    const prevConvId = detectConversationId() || lastDetectedConvId;

    // Notify and close active WS bridges cleanly (code 1012 Service Restart) so browser xterm reconnects
    for (const c of Array.from(clients)) {
      try {
        c.sendText(JSON.stringify({
          type: 'meta',
          restarting: true,
          conversationId: cleanConvId,
          sessionName: cleanSession,
        }));
      } catch {
        // ignore
      }
      c.close(1012, 'session restarting');
    }

    // Kill ONLY our dedicated session, then wait for old agy processes & presence flock to fully release
    runTmuxSync(['kill-session', '-t', exactTarget], { allowError: true });
    if (oldPids.length > 0) {
      await waitForProcessAndLockRelease({
        oldPids,
        conversationId: cleanConvId || prevConvId,
        timeoutMs: 4000,
      });
    }
    lastDetectedConvId = cleanConvId;

    return ensureSession({
      conversationId: cleanConvId,
      cols,
      rows,
      forceFresh: Boolean(fresh),
    });
  }

  function handleUpgrade(req, socket, head = Buffer.alloc(0)) {
    const upgradeHeader = String(req.headers?.upgrade || '').toLowerCase();
    const wsKey = req.headers?.['sec-websocket-key'];
    if (upgradeHeader !== 'websocket' || !wsKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const cols = clampInt(url.searchParams.get('cols'), 20, 500, 100);
    const rows = clampInt(url.searchParams.get('rows'), 8, 200, 36);

    const acceptKey = computeWsAcceptKey(wsKey);
    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      '\r\n',
    ].join('\r\n');

    try {
      socket.setNoDelay?.(true);
      socket.write(responseHeaders);
    } catch {
      socket.destroy();
      return;
    }

    let closed = false;
    let bridge = null;
    let currentCols = cols;
    let currentRows = rows;
    let recvBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragOpcode = null;
    let fragChunks = [];
    const timers = [];

    const safeWriteSocket = (buf) => {
      if (closed || socket.destroyed || !socket.writable) return;
      try {
        socket.write(buf);
      } catch {
        cleanup();
      }
    };

    const sendText = (str) => safeWriteSocket(encodeWsFrame(String(str), { opcode: 0x1 }));
    const sendBinary = (buf) => safeWriteSocket(encodeWsFrame(buf, { opcode: 0x2 }));
    const outCoalescer = createOutputCoalescer((combined) => {
      if (!closed && combined.length > 0) {
        sendBinary(combined);
      }
    });

    const sendBridgeCommand = (obj) => {
      if (closed || !bridge || !bridge.stdin || bridge.stdin.destroyed || !bridge.stdin.writable) return;
      try {
        bridge.stdin.write(`${JSON.stringify(obj)}\n`);
      } catch {
        // ignore EPIPE
      }
    };

    const closeWs = (code = 1000, reason = '') => {
      if (closed) return;
      try {
        const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 120);
        const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
        payload.writeUInt16BE(code, 0);
        reasonBuf.copy(payload, 2);
        safeWriteSocket(encodeWsFrame(payload, { opcode: 0x8 }));
      } catch {
        // ignore
      }
      cleanup();
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      outCoalescer.dispose();
      for (const t of timers) clearTimeout(t);
      timers.length = 0;
      clients.delete(clientObj);

      if (bridge) {
        const proc = bridge;
        bridge = null;
        try { proc.stdin?.end(); } catch { /* ignore */ }
        try { proc.kill('SIGTERM'); } catch { /* ignore */ }
        const kt = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        }, 1500);
        kt.unref?.();
      }

      try {
        if (!socket.destroyed) socket.end();
      } catch {
        // ignore
      }
    };

    const clientObj = {
      socket,
      sendText,
      sendBinary,
      close: closeWs,
      cleanup,
    };
    clients.add(clientObj);

    const handleClientMessage = (opcode, payload) => {
      if (opcode === 0x8) {
        // Close frame
        closeWs(1000, 'bye');
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong echoing payload
        safeWriteSocket(encodeWsFrame(payload, { opcode: 0xa }));
        return;
      }
      if (opcode === 0xa) {
        // Pong
        return;
      }
      if (opcode === 0x2) {
        // Raw binary terminal input
        sendBridgeCommand({ type: 'input', data: payload.toString('utf8') });
        return;
      }
      if (opcode === 0x1) {
        const text = payload.toString('utf8');
        let parsed = null;
        if (text.trim().startsWith('{')) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = null;
          }
        }
        if (parsed && typeof parsed === 'object') {
          if (parsed.type === 'input' && typeof parsed.data === 'string') {
            sendBridgeCommand({ type: 'input', data: parsed.data });
            if (!lastDetectedConvId && /[\r\n]/.test(parsed.data)) {
              const t = setTimeout(() => {
                if (!closed) detectConversationId();
              }, 2000);
              t.unref?.();
              timers.push(t);
            }
            return;
          }
          if (parsed.type === 'resize') {
            const nextCols = clampInt(parsed.cols, 20, 500, currentCols);
            const nextRows = clampInt(parsed.rows, 8, 200, currentRows);
            if (nextCols === currentCols && nextRows === currentRows) {
              return;
            }
            currentCols = nextCols;
            currentRows = nextRows;
            sendBridgeCommand({
              type: 'resize',
              cols: nextCols,
              rows: nextRows,
            });
            return;
          }
          if (parsed.type === 'ping') {
            sendText(JSON.stringify({ type: 'pong', ts: Date.now() }));
            return;
          }
        }
        // Fallback: forward plain text directly as terminal input
        if (text) {
          sendBridgeCommand({ type: 'input', data: text });
        }
      }
    };

    const drainFrames = () => {
      if (closed || recvBuf.length === 0) return;
      let decoded;
      try {
        decoded = decodeWsFrames(recvBuf);
      } catch {
        closeWs(1009, 'frame error');
        return;
      }
      recvBuf = decoded.remaining;

      for (const frame of decoded.frames) {
        // Control frames (ping/pong/close) can be interleaved even mid-fragmentation
        if (frame.opcode >= 0x8) {
          handleClientMessage(frame.opcode, frame.payload);
          if (closed) return;
          continue;
        }
        if (frame.opcode === 0x0) {
          // Continuation frame
          if (fragOpcode === null) continue;
          fragChunks.push(frame.payload);
          if (frame.fin) {
            const full = Buffer.concat(fragChunks);
            const op = fragOpcode;
            fragOpcode = null;
            fragChunks = [];
            handleClientMessage(op, full);
          }
        } else if (!frame.fin) {
          fragOpcode = frame.opcode;
          fragChunks = [frame.payload];
        } else {
          handleClientMessage(frame.opcode, frame.payload);
        }
        if (closed) return;
      }
    };

    socket.on('data', (chunk) => {
      if (closed) return;
      recvBuf = recvBuf.length > 0 ? Buffer.concat([recvBuf, chunk]) : Buffer.from(chunk);
      drainFrames();
    });
    socket.on('close', cleanup);
    socket.on('end', cleanup);
    socket.on('error', cleanup);

    // Ensure session exists and attach a dedicated `pty_bridge.py` -> `tmux attach-session -t =<sessionName>`
    (async () => {
      try {
        const status = await ensureSession({ cols, rows });
        if (closed) return;

        sendText(JSON.stringify({
          type: 'meta',
          conversationId: status.conversationId,
          sessionName: status.sessionName,
          running: status.running,
          paneCommand: status.paneCommand,
          lockedElsewhere: status.lockedElsewhere,
        }));

        bridge = nodeSpawn(
          'python3',
          ['-u', PTY_BRIDGE_PATH, String(cols), String(rows), '--', 'tmux', '-L', socketName, 'attach-session', '-t', exactTarget],
          {
            cwd: resolvedWorkspace,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: process.env,
          },
        );

        bridge.stdout.on('data', (chunk) => {
          if (!closed && chunk.length > 0) {
            outCoalescer.push(chunk);
          }
        });

        bridge.stderr.on('data', () => {
          // Suppress noisy bridge stderr
        });

        bridge.on('error', (err) => {
          if (!closed) {
            outCoalescer.flush();
            sendText(JSON.stringify({ type: 'error', error: err.message }));
            closeWs(1011, 'pty bridge error');
          }
        });

        bridge.on('close', () => {
          if (!closed) {
            outCoalescer.flush();
            closeWs(1000, 'terminal detached');
          }
        });

        // Process any frames that arrived during ensureSession
        drainFrames();

        // Keepalive WS ping every 25s
        const pingInterval = setInterval(() => {
          if (!closed) safeWriteSocket(encodeWsFrame(Buffer.from('tm'), { opcode: 0x9 }));
        }, 25_000);
        pingInterval.unref?.();
        timers.push(pingInterval);

        // Periodic conversationId detection at +2s and +6s after connect
        for (const delay of [2000, 6000]) {
          const t = setTimeout(() => {
            if (!closed) detectConversationId();
          }, delay);
          t.unref?.();
          timers.push(t);
        }
      } catch (err) {
        if (!closed) {
          sendText(JSON.stringify({ type: 'error', error: err?.message || String(err) }));
          closeWs(1011, 'session init failed');
        }
      }
    })();
  }

  /**
   * Persist pasted image bytes to a private temp file and inject into the live tmux session:
   * - If DISPLAY is set and size <= 3 MiB: load X11 clipboard via detached xclip, verify TARGETS,
   *   and send raw Ctrl+V (`send-keys -H 16`).
   * - Otherwise (no DISPLAY, > 3 MiB, or xclip unavailable/unhealthy): bracketed-paste `${filePath} `
   *   via tmux `load-buffer` + `paste-buffer -d -p`.
   */
  async function pasteImage(imageBytes, mimeType, opts = {}) {
    if (!Buffer.isBuffer(imageBytes)) {
      throw createHttpError(400, 'imageBytes must be a Buffer');
    }
    if (imageBytes.length === 0) {
      throw createHttpError(400, 'Image payload cannot be empty');
    }
    if (imageBytes.length > MAX_PASTE_IMAGE_BYTES) {
      throw createHttpError(413, 'Image payload exceeds maximum size of 24 MiB');
    }

    const { mimeType: safeMime, ext } = normalizeImageMimeType(mimeType);

    const execFileImpl = opts.execFile || defaultExecFile || nodeExecFile;
    const spawnImpl = opts.spawn || defaultSpawn || nodeSpawn;
    const pasteDir = opts.tmpDir || defaultTmpDir || DEFAULT_PASTE_TMP_DIR;
    const killFn = opts.killProcessGroup || defaultKillProcessGroup || defaultKillPg;
    const effectiveDisplay = opts.display !== undefined
      ? opts.display
      : (defaultDisplay !== undefined ? defaultDisplay : process.env.DISPLAY);
    const hasDisplay = typeof effectiveDisplay === 'string' && effectiveDisplay.trim().length > 0;
    const xclipLoadTimeoutMs = Number.isFinite(opts.xclipLoadTimeoutMs)
      ? Math.max(50, opts.xclipLoadTimeoutMs)
      : 1500;
    const xclipSettleMs = Number.isFinite(opts.xclipSettleMs)
      ? Math.max(0, opts.xclipSettleMs)
      : 35;
    const xclipProbeTimeoutMs = Number.isFinite(opts.xclipProbeTimeoutMs)
      ? Math.max(50, opts.xclipProbeTimeoutMs)
      : 600;
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

    await fs.promises.mkdir(pasteDir, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(pasteDir, 0o700).catch(() => {});
    await pruneOldPasteFiles(pasteDir, { nowMs });

    const fileName = `img-${nowMs}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
    const filePath = path.join(pasteDir, fileName);
    await fs.promises.writeFile(filePath, imageBytes, { mode: 0o600 });
    await fs.promises.chmod(filePath, 0o600).catch(() => {});

    // xclip 0.13 deadlocks in X11 INCR mode when serving > XExtendedMaxRequestSize (~4 MiB)
    // under concurrent SelectionRequests. Only load into X11 clipboard when strictly within
    // single-shot bounds (<= 3 MiB), verify TARGETS responds promptly, and otherwise paste
    // the lossless temp file path cleanly.
    if (hasDisplay && imageBytes.length <= XCLIP_SAFE_MAX_BYTES) {
      terminateTrackedXclip(killFn);
      const xclipEnv = { ...process.env, DISPLAY: effectiveDisplay.trim() };
      const loadedPgid = await new Promise((resolve) => {
        try {
          const child = spawnImpl(
            'xclip',
            ['-selection', 'clipboard', '-t', safeMime, '-i', filePath],
            {
              stdio: 'ignore',
              detached: true,
              env: xclipEnv,
            },
          );
          const pid = Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : null;
          let settled = false;
          const finish = (ok) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(ok ? pid : null);
          };
          const timer = setTimeout(() => {
            if (pid) {
              try {
                killFn(pid, 'SIGKILL');
              } catch {
                // ignore
              }
            }
            finish(false);
          }, xclipLoadTimeoutMs);
          child.on('error', () => finish(false));
          child.on('exit', (code) => finish(code === 0));
          child.on('close', (code) => finish(code === 0));
          child.unref?.();
        } catch {
          resolve(null);
        }
      });

      if (loadedPgid !== null) {
        trackXclipPgid(loadedPgid, killFn);
        if (xclipSettleMs > 0) {
          await sleep(xclipSettleMs);
        }
        const healthy = await probeXclipTargets(spawnImpl, safeMime, {
          timeoutMs: xclipProbeTimeoutMs,
          env: xclipEnv,
        });
        if (healthy) {
          await runExecFile(
            execFileImpl,
            'tmux',
            ['-L', socketName, 'send-keys', '-t', exactTarget, '-H', '16'],
            { timeout: 5000, encoding: 'utf8' },
          );
          return { ok: true, mode: 'clipboard', path: filePath };
        }
        // Clipboard owner hung or was rejected — clean up and fall back to file path
        terminateTrackedXclip(killFn);
      }
    }

    const bufferName = `_tp_img_${crypto.randomBytes(6).toString('hex')}`;
    await runTmuxWithStdin(
      spawnImpl,
      ['-L', socketName, 'load-buffer', '-b', bufferName, '-'],
      `${filePath} `,
      8000,
    );
    try {
      await runExecFile(
        execFileImpl,
        'tmux',
        ['-L', socketName, 'paste-buffer', '-d', '-p', '-b', bufferName, '-t', exactTarget],
        { timeout: 5000, encoding: 'utf8' },
      );
    } catch (err) {
      await runExecFile(
        execFileImpl,
        'tmux',
        ['-L', socketName, 'delete-buffer', '-b', bufferName],
        { timeout: 3000, encoding: 'utf8' },
      ).catch(() => {});
      throw err;
    }

    return { ok: true, mode: 'path', path: filePath };
  }

  function shutdown() {
    terminateTrackedXclip();
    // Detach all active WebSocket/PTY bridges while keeping `trainmon_site_ai` tmux session alive across restarts!
    for (const c of Array.from(clients)) {
      c.close(1001, 'server restarting');
    }
  }

  return {
    ensureSession,
    restartSession,
    getStatus,
    detectConversationId,
    pasteImage,
    handleUpgrade,
    shutdown,
    dispose: shutdown,
  };
}
