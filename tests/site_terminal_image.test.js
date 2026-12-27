import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  createSiteTerminal,
  MAX_PASTE_IMAGE_BYTES,
  normalizeImageMimeType,
  XCLIP_SAFE_MAX_BYTES,
} from '../src/site_terminal.js';
import { createAppServer } from '../src/server.js';
import { api, pasteAssistantTerminalImage } from '../public/js/api.js';

function makeTempDir(prefix = 'tp-image-paste-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeChild({ pid = null } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdinChunks = [];
  child.stdinEnded = false;
  child.unrefCalled = false;
  child.killedWith = [];
  child.stdin = new EventEmitter();
  child.stdin.write = (chunk) => {
    child.stdinChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
    return true;
  };
  child.stdin.end = () => {
    child.stdinEnded = true;
  };
  child.unref = () => {
    child.unrefCalled = true;
  };
  child.kill = (sig) => {
    child.killedWith.push(sig);
  };
  return child;
}

function rawHttpRequest(urlStr, { method = 'POST', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    let settled = false;
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const rawBuf = Buffer.concat(chunks);
          const enc = String(res.headers['content-encoding'] || '').toLowerCase();
          let decoded = rawBuf;
          if (rawBuf.length > 0 && enc === 'br') {
            decoded = zlib.brotliDecompressSync(rawBuf);
          } else if (rawBuf.length > 0 && enc === 'gzip') {
            decoded = zlib.gunzipSync(rawBuf);
          }
          const text = decoded.toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', (err) => {
      if (settled) return;
      // If server closed connection early with 413, response event may still settle shortly after;
      // only reject if no response arrived.
      setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      }, 20);
    });
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

// ============================================================================
// 1. Input validation, MIME normalization, and temp file lifecycle
// ============================================================================

test('pasteImage validates Buffer, non-empty, <= 24 MiB, and allowed MIME types (normalizing image/jpg -> image/jpeg)', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const execCalls = [];
  const spawnCalls = [];
  const term = createSiteTerminal({
    sessionName: 'test_site_ai',
    tmpDir,
    display: '',
    execFile: async (cmd, args) => {
      execCalls.push({ cmd, args });
      return { stdout: '', stderr: '' };
    },
    spawn: (cmd, args) => {
      spawnCalls.push({ cmd, args });
      const child = createFakeChild({ pid: 2001 });
      queueMicrotask(() => child.emit('close', 0));
      return child;
    },
  });

  // normalizeImageMimeType checks
  assert.deepEqual(normalizeImageMimeType('image/png'), { mimeType: 'image/png', ext: 'png' });
  assert.deepEqual(normalizeImageMimeType('image/jpeg'), { mimeType: 'image/jpeg', ext: 'jpg' });
  assert.deepEqual(normalizeImageMimeType('IMAGE/JPG '), { mimeType: 'image/jpeg', ext: 'jpg' });
  assert.deepEqual(normalizeImageMimeType('image/webp'), { mimeType: 'image/webp', ext: 'webp' });
  assert.deepEqual(normalizeImageMimeType('image/gif'), { mimeType: 'image/gif', ext: 'gif' });
  assert.deepEqual(normalizeImageMimeType('image/bmp'), { mimeType: 'image/bmp', ext: 'bmp' });

  // Non-Buffer rejected with 400
  await assert.rejects(
    () => term.pasteImage('not-a-buffer', 'image/png'),
    (err) => err.statusCode === 400 && /Buffer/i.test(err.message),
  );

  // Empty Buffer rejected with 400
  await assert.rejects(
    () => term.pasteImage(Buffer.alloc(0), 'image/png'),
    (err) => err.statusCode === 400 && /empty/i.test(err.message),
  );

  // Oversized (> 24 MiB) rejected with 413
  const oversized = Buffer.alloc(MAX_PASTE_IMAGE_BYTES + 1, 0xab);
  await assert.rejects(
    () => term.pasteImage(oversized, 'image/png'),
    (err) => err.statusCode === 413 && /24 MiB/i.test(err.message),
  );

  // Disallowed MIME types rejected with 400
  for (const badMime of ['', 'text/plain', 'image/svg+xml', 'application/octet-stream', null]) {
    await assert.rejects(
      () => term.pasteImage(Buffer.from([1, 2, 3]), badMime),
      (err) => err.statusCode === 400 && /Unsupported image MIME/i.test(err.message),
    );
  }

  // Zero subprocesses spawned for rejected inputs
  assert.equal(execCalls.length, 0);
  assert.equal(spawnCalls.length, 0);

  // image/jpg normalized to image/jpeg and saved with .jpg extension + 0o600 permissions
  const payload = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const res = await term.pasteImage(payload, 'image/jpg');
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'path');
  assert.match(path.basename(res.path), /^img-\d+-[0-9a-f]{8}\.jpg$/);
  assert.deepEqual(fs.readFileSync(res.path), payload);
  assert.equal(fs.statSync(tmpDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(res.path).mode & 0o777, 0o600);
});

test('pasteImage prunes temp files older than 24h on best-effort basis while keeping fresh and unrelated files', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
  const stalePath = path.join(tmpDir, 'img-1700000000000-deadbeef.png');
  const freshPath = path.join(tmpDir, 'img-1790000000000-cafebabe.jpg');
  const unrelatedPath = path.join(tmpDir, 'keep-me.txt');

  fs.writeFileSync(stalePath, 'stale');
  fs.writeFileSync(freshPath, 'fresh');
  fs.writeFileSync(unrelatedPath, 'keep');

  const staleSec = (nowMs - 25 * 60 * 60 * 1000) / 1000;
  const freshSec = (nowMs - 2 * 60 * 60 * 1000) / 1000;
  fs.utimesSync(stalePath, staleSec, staleSec);
  fs.utimesSync(freshPath, freshSec, freshSec);
  fs.utimesSync(unrelatedPath, staleSec, staleSec);

  const term = createSiteTerminal({
    sessionName: 'test_site_ai',
    tmpDir,
    display: '',
    execFile: async () => ({ stdout: '', stderr: '' }),
    spawn: () => {
      const child = createFakeChild({ pid: 2100 });
      queueMicrotask(() => child.emit('close', 0));
      return child;
    },
  });

  const res = await term.pasteImage(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png', { nowMs });
  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(stalePath), false, 'stale img-* file >24h should be pruned');
  assert.equal(fs.existsSync(freshPath), true, 'recent img-* file <24h should remain');
  assert.equal(fs.existsSync(unrelatedPath), true, 'unrelated file should never be pruned');
  assert.equal(fs.existsSync(res.path), true, 'newly written image file should exist');
});

// ============================================================================
// 2. Clipboard mode (DISPLAY set, <= 3 MiB, xclip TARGETS succeeds) + cleanup
// ============================================================================

test('pasteImage clipboard mode loads xclip detached, probes TARGETS, sends Ctrl+V (-H 16), and cleans up prior xclip pgid & on dispose()', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const execCalls = [];
  const spawnCalls = [];
  const killedPgs = [];
  let nextPid = 41000;

  const term = createSiteTerminal({
    sessionName: 'custom_ai_sess',
    tmpDir,
    display: ':0',
    killProcessGroup: (pgid, sig) => {
      killedPgs.push({ pgid, sig });
    },
    execFile: async (cmd, args) => {
      execCalls.push({ cmd, args });
      return { stdout: '', stderr: '' };
    },
    spawn: (cmd, args, opts) => {
      const pid = ++nextPid;
      const child = createFakeChild({ pid });
      spawnCalls.push({ cmd, args, opts, child, pid });
      if (cmd === 'xclip' && args.includes('-i')) {
        queueMicrotask(() => child.emit('exit', 0));
      } else if (cmd === 'xclip' && args.includes('TARGETS')) {
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('TIMESTAMP\nTARGETS\nimage/jpeg\nimage/png\n'));
          child.emit('close', 0);
        });
      }
      return child;
    },
  });

  // First paste: image/jpg should normalize to image/jpeg when invoking xclip
  const res1 = await term.pasteImage(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpg', {
    xclipSettleMs: 0,
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.mode, 'clipboard');
  assert.match(res1.path, /\.jpg$/);

  assert.equal(spawnCalls.length, 2);
  // 1) xclip -selection clipboard -t image/jpeg -i <filePath> (detached + stdio: ignore + unref)
  assert.equal(spawnCalls[0].cmd, 'xclip');
  assert.deepEqual(spawnCalls[0].args, ['-selection', 'clipboard', '-t', 'image/jpeg', '-i', res1.path]);
  assert.equal(spawnCalls[0].opts.detached, true);
  assert.equal(spawnCalls[0].opts.stdio, 'ignore');
  assert.equal(spawnCalls[0].opts.env.DISPLAY, ':0');
  assert.equal(spawnCalls[0].child.unrefCalled, true);

  // 2) xclip -selection clipboard -o -t TARGETS
  assert.equal(spawnCalls[1].cmd, 'xclip');
  assert.deepEqual(spawnCalls[1].args, ['-selection', 'clipboard', '-o', '-t', 'TARGETS']);

  // 3) tmux -L custom_ai_sess send-keys -t =custom_ai_sess -H 16
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].cmd, 'tmux');
  assert.deepEqual(execCalls[0].args, ['-L', 'custom_ai_sess', 'send-keys', '-t', '=custom_ai_sess', '-H', '16']);
  assert.equal(killedPgs.length, 0);

  const firstXclipPid = spawnCalls[0].pid;

  // Second paste: must clean up first detached xclip pgid first!
  const res2 = await term.pasteImage(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png', {
    xclipSettleMs: 0,
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.mode, 'clipboard');
  assert.deepEqual(killedPgs, [{ pgid: firstXclipPid, sig: 'SIGTERM' }]);

  const secondXclipPid = spawnCalls[2].pid;

  // dispose() / shutdown() must also clean up the active detached xclip pgid
  term.dispose();
  assert.deepEqual(killedPgs, [
    { pgid: firstXclipPid, sig: 'SIGTERM' },
    { pgid: secondXclipPid, sig: 'SIGTERM' },
  ]);

  // Idempotent second shutdown() does not double-kill
  term.shutdown();
  assert.equal(killedPgs.length, 2);
});

// ============================================================================
// 3. Path fallback (> 3 MiB, missing DISPLAY, xclip error / TARGETS failure)
// ============================================================================

test('pasteImage falls back to tmux load-buffer + paste-buffer -d -p when image > 3 MiB', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const execCalls = [];
  const spawnCalls = [];

  const term = createSiteTerminal({
    sessionName: 'trainmon_site_ai',
    tmpDir,
    display: ':0',
    execFile: async (cmd, args) => {
      execCalls.push({ cmd, args });
      return { stdout: '', stderr: '' };
    },
    spawn: (cmd, args) => {
      const child = createFakeChild({ pid: 50001 });
      spawnCalls.push({ cmd, args, child });
      queueMicrotask(() => child.emit('close', 0));
      return child;
    },
  });

  const bigPng = Buffer.alloc(XCLIP_SAFE_MAX_BYTES + 1, 0x42);
  const res = await term.pasteImage(bigPng, 'image/png');
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'path');

  // xclip must NEVER be spawned when > 3 MiB
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].cmd, 'tmux');
  assert.equal(spawnCalls[0].args[0], '-L');
  assert.equal(spawnCalls[0].args[1], 'trainmon_site_ai');
  assert.equal(spawnCalls[0].args[2], 'load-buffer');
  assert.equal(spawnCalls[0].args[3], '-b');
  const bufName = spawnCalls[0].args[4];
  assert.match(bufName, /^_tp_img_[0-9a-f]{12}$/);
  assert.equal(spawnCalls[0].args[5], '-');

  // Verify stdin written to load-buffer is `${filePath} `
  const stdinText = Buffer.concat(spawnCalls[0].child.stdinChunks).toString('utf8');
  assert.equal(stdinText, `${res.path} `);
  assert.equal(spawnCalls[0].child.stdinEnded, true);

  // Verify paste-buffer -d -p -b <uniqueBuf> -t =trainmon_site_ai
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].cmd, 'tmux');
  assert.deepEqual(execCalls[0].args, [
    '-L',
    'trainmon_site_ai',
    'paste-buffer',
    '-d',
    '-p',
    '-b',
    bufName,
    '-t',
    '=trainmon_site_ai',
  ]);
});

test('pasteImage falls back to path mode when DISPLAY is missing', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const spawnCmds = [];
  const execCalls = [];
  const term = createSiteTerminal({
    sessionName: 'trainmon_site_ai',
    tmpDir,
    display: null,
    execFile: async (cmd, args) => {
      execCalls.push({ cmd, args });
      return { stdout: '', stderr: '' };
    },
    spawn: (cmd, args) => {
      spawnCmds.push({ cmd, args });
      const child = createFakeChild({ pid: 50002 });
      queueMicrotask(() => child.emit('close', 0));
      return child;
    },
  });

  const res = await term.pasteImage(Buffer.from([1, 2, 3, 4]), 'image/webp');
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'path');
  assert.match(res.path, /\.webp$/);
  assert.equal(spawnCmds.every((c) => c.cmd === 'tmux'), true);
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].args[2], 'paste-buffer');
});

test('pasteImage falls back to path mode and cleans up xclip when xclip fails or TARGETS probe fails/times out', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Case A: xclip spawn emits ENOENT
  {
    const execCalls = [];
    const spawnCalls = [];
    const term = createSiteTerminal({
      sessionName: 'trainmon_site_ai',
      tmpDir,
      display: ':0',
      execFile: async (cmd, args) => {
        execCalls.push({ cmd, args });
        return { stdout: '', stderr: '' };
      },
      spawn: (cmd, args) => {
        const child = createFakeChild({ pid: cmd === 'xclip' ? null : 51001 });
        spawnCalls.push({ cmd, args });
        queueMicrotask(() => {
          if (cmd === 'xclip') {
            child.emit('error', Object.assign(new Error('spawn xclip ENOENT'), { code: 'ENOENT' }));
          } else {
            child.emit('close', 0);
          }
        });
        return child;
      },
    });

    const res = await term.pasteImage(Buffer.from([1, 2, 3]), 'image/png', { xclipSettleMs: 0 });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'path');
    assert.equal(spawnCalls[0].cmd, 'xclip');
    assert.equal(spawnCalls[1].cmd, 'tmux');
    assert.equal(execCalls[0].args[2], 'paste-buffer');
  }

  // Case B: xclip -i succeeds, but TARGETS probe does NOT contain expected MIME -> kills xclip pgid & falls back
  {
    const killedPgs = [];
    const execCalls = [];
    const term = createSiteTerminal({
      sessionName: 'trainmon_site_ai',
      tmpDir,
      display: ':0',
      killProcessGroup: (pgid, sig) => killedPgs.push({ pgid, sig }),
      execFile: async (cmd, args) => {
        execCalls.push({ cmd, args });
        return { stdout: '', stderr: '' };
      },
      spawn: (cmd, args) => {
        const child = createFakeChild({ pid: cmd === 'xclip' && args.includes('-i') ? 62001 : 62002 });
        if (cmd === 'xclip' && args.includes('-i')) {
          queueMicrotask(() => child.emit('exit', 0));
        } else if (cmd === 'xclip' && args.includes('TARGETS')) {
          queueMicrotask(() => {
            child.stdout.emit('data', Buffer.from('UTF8_STRING\nSTRING\n'));
            child.emit('close', 0);
          });
        } else {
          queueMicrotask(() => child.emit('close', 0));
        }
        return child;
      },
    });

    const res = await term.pasteImage(Buffer.from([1, 2, 3]), 'image/png', { xclipSettleMs: 0 });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'path');
    assert.deepEqual(killedPgs, [{ pgid: 62001, sig: 'SIGTERM' }]);
    assert.equal(execCalls[0].args[2], 'paste-buffer');
  }

  // Case C: xclip TARGETS probe times out -> kills probe & xclip pgid & falls back
  {
    const killedPgs = [];
    let probeChild = null;
    const term = createSiteTerminal({
      sessionName: 'trainmon_site_ai',
      tmpDir,
      display: ':0',
      killProcessGroup: (pgid, sig) => killedPgs.push({ pgid, sig }),
      execFile: async () => ({ stdout: '', stderr: '' }),
      spawn: (cmd, args) => {
        const child = createFakeChild({ pid: cmd === 'xclip' && args.includes('-i') ? 63001 : 63002 });
        if (cmd === 'xclip' && args.includes('-i')) {
          queueMicrotask(() => child.emit('exit', 0));
        } else if (cmd === 'xclip' && args.includes('TARGETS')) {
          probeChild = child; // never closes -> triggers timeout
        } else {
          queueMicrotask(() => child.emit('close', 0));
        }
        return child;
      },
    });

    const res = await term.pasteImage(Buffer.from([1, 2, 3]), 'image/gif', {
      xclipSettleMs: 0,
      xclipProbeTimeoutMs: 60,
    });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'path');
    assert.deepEqual(probeChild.killedWith, ['SIGKILL']);
    assert.deepEqual(killedPgs, [{ pgid: 63001, sig: 'SIGTERM' }]);
  }

  // Case D: xclip -i loader hangs past xclipLoadTimeoutMs -> SIGKILL pgid & falls back
  {
    const killedPgs = [];
    const execCalls = [];
    const term = createSiteTerminal({
      sessionName: 'trainmon_site_ai',
      tmpDir,
      display: ':0',
      killProcessGroup: (pgid, sig) => killedPgs.push({ pgid, sig }),
      // Exercise Node callback-style execFile mock as well
      execFile: (cmd, args, _opts, cb) => {
        execCalls.push({ cmd, args });
        cb(null, '', '');
      },
      spawn: (cmd, args) => {
        const child = createFakeChild({ pid: cmd === 'xclip' ? 64001 : 64002 });
        if (cmd !== 'xclip') {
          queueMicrotask(() => child.emit('close', 0));
        }
        // xclip loader intentionally never exits -> triggers xclipLoadTimeoutMs
        return child;
      },
    });

    const res = await term.pasteImage(Buffer.from([1, 2, 3]), 'image/bmp', {
      xclipLoadTimeoutMs: 60,
      xclipSettleMs: 0,
    });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'path');
    assert.match(res.path, /\.bmp$/);
    assert.deepEqual(killedPgs, [{ pgid: 64001, sig: 'SIGKILL' }]);
    assert.equal(execCalls.length, 1);
    assert.equal(execCalls[0].args[2], 'paste-buffer');
  }
});

test('pasteImage deletes temporary tmux buffer if paste-buffer fails', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const execCalls = [];
  const term = createSiteTerminal({
    sessionName: 'trainmon_site_ai',
    tmpDir,
    display: '',
    execFile: async (cmd, args) => {
      execCalls.push({ cmd, args });
      if (args.includes('paste-buffer')) {
        throw new Error("can't find session: trainmon_site_ai");
      }
      return { stdout: '', stderr: '' };
    },
    spawn: () => {
      const child = createFakeChild({ pid: 70001 });
      queueMicrotask(() => child.emit('close', 0));
      return child;
    },
  });

  await assert.rejects(
    () => term.pasteImage(Buffer.from([1, 2, 3]), 'image/png'),
    /can't find session/,
  );
  assert.equal(execCalls.length, 2);
  assert.equal(execCalls[0].args[2], 'paste-buffer');
  assert.equal(execCalls[1].args[2], 'delete-buffer');
  assert.equal(execCalls[1].args[4], execCalls[0].args[6]);
});

// ============================================================================
// 4. HTTP route POST /api/assistant/terminal/paste-image
// ============================================================================

test('HTTP POST /api/assistant/terminal/paste-image handles valid requests, data-URL prefix, 400 validation, 413 oversized, and 500 errors', async (t) => {
  const dataDir = makeTempDir('tp-http-data-');
  const tmpDir = makeTempDir('tp-http-paste-');
  const sshCfg = path.join(dataDir, 'ssh_config');
  fs.writeFileSync(sshCfg, 'Host localhost\n', 'utf8');

  const receivedCalls = [];
  let forceThrowError = null;

  const mockTerminal = {
    getStatus: () => ({
      running: true,
      sessionName: 'trainmon_site_ai',
      paneCommand: 'agy',
      conversationId: null,
      clients: 0,
    }),
    shutdown: () => {},
    pasteImage: async (bytes, mimeType) => {
      if (forceThrowError) throw forceThrowError;
      receivedCalls.push({ bytes, mimeType });
      return {
        ok: true,
        mode: 'clipboard',
        path: path.join(tmpDir, 'img-mock.png'),
      };
    },
  };

  const app = createAppServer({
    dataDir,
    sshConfigPath: sshCfg,
    startBackgroundLoops: false,
    siteTerminal: mockTerminal,
    collectors: {
      ensureSshControlDir: () => {},
      collectHostTelemetry: async () => ({ reachable: false, gpus: [], panes: [], disks: [] }),
    },
  });

  const addr = await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1) Valid raw base64 PNG request
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const resOk = await rawHttpRequest(`${baseUrl}/api/assistant/terminal/paste-image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mimeType: 'image/png',
      dataBase64: pngBytes.toString('base64'),
      filename: 'screenshot.png',
    }),
  });
  assert.equal(resOk.status, 200);
  assert.deepEqual(resOk.json, {
    ok: true,
    mode: 'clipboard',
    path: path.join(tmpDir, 'img-mock.png'),
  });
  assert.equal(receivedCalls.length, 1);
  assert.equal(receivedCalls[0].mimeType, 'image/png');
  assert.deepEqual(receivedCalls[0].bytes, pngBytes);

  // 2) Valid data:...;base64, prefix + image/jpg normalization
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const resDataUrl = await rawHttpRequest(`${baseUrl}/api/assistant/terminal/paste-image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mimeType: 'image/jpg',
      dataBase64: `data:image/jpeg;base64,${jpgBytes.toString('base64')}`,
    }),
  });
  assert.equal(resDataUrl.status, 200);
  assert.equal(resDataUrl.json.ok, true);
  assert.equal(receivedCalls.length, 2);
  assert.equal(receivedCalls[1].mimeType, 'image/jpeg');
  assert.deepEqual(receivedCalls[1].bytes, jpgBytes);

  // 3) 400 Invalid JSON
  const resBadJson = await rawHttpRequest(`${baseUrl}/api/assistant/terminal/paste-image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not-json',
  });
  assert.equal(resBadJson.status, 400);
  assert.equal(resBadJson.json.ok, false);
  assert.match(resBadJson.json.error, /Invalid JSON/i);

  // 4) 400 Unsupported MIME
  const resBadMime = await rawHttpRequest(`${baseUrl}/api/assistant/terminal/paste-image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mimeType: 'image/svg+xml',
      dataBase64: pngBytes.toString('base64'),
    }),
  });
  assert.equal(resBadMime.status, 400);
  assert.equal(resBadMime.json.ok, false);
  assert.match(resBadMime.json.error, /Unsupported image MIME/i);

  // 5) 400 Empty / invalid base64
  const resEmptyB64 = await rawHttpRequest(`${baseUrl}/api/assistant/terminal/paste-image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mimeType: 'image/png', dataBase64: '   ' }),
  });
  assert.equal(resEmptyB64.status, 400);
  assert.equal(resEmptyB64.json.ok, false);

  const resBadB64 = await rawHttpRequest(`${baseUrl}/api/assistant/terminal/paste-image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mimeType: 'image/png', dataBase64: '!!!not-valid-base64!!!' }),
  });
  assert.equal(resBadB64.status, 400);
  assert.equal(resBadB64.json.ok, false);

  // 6) 413 Decoded image > 24 MiB (within 36 MiB JSON body limit)
  const over24MiB = Buffer.alloc(MAX_PASTE_IMAGE_BYTES + 3, 0x55).toString('base64');
  const resOverDecoded = await rawHttpRequest(`${baseUrl}/api/assistant/terminal/paste-image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mimeType: 'image/png',
      dataBase64: over24MiB,
    }),
  });
  assert.equal(resOverDecoded.status, 413);
  assert.equal(resOverDecoded.json.ok, false);
  assert.match(resOverDecoded.json.error, /24 MiB/i);

  // 7) 413 Raw HTTP body > 36 MiB (readJsonBody body limit)
  const over36MiBHeaderOnly = await rawHttpRequest(`${baseUrl}/api/assistant/terminal/paste-image`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': String(36 * 1024 * 1024 + 1024),
    },
    body: '{}',
  });
  assert.equal(over36MiBHeaderOnly.status, 413);
  assert.equal(over36MiBHeaderOnly.json.ok, false);
  assert.match(over36MiBHeaderOnly.json.error, /too large/i);

  // 7b) > 2 MiB JSON body (e.g. 2.5 MiB binary = ~3.3 MiB base64) is ACCEPTED on paste-image
  //     while default 2 MiB readJsonBody limit still rejects > 2 MiB streaming bodies on other routes
  const midBytes = Buffer.alloc(Math.floor(2.5 * 1024 * 1024), 0x33);
  const resMid = await rawHttpRequest(`${baseUrl}/api/assistant/terminal/paste-image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mimeType: 'image/png', dataBase64: midBytes.toString('base64') }),
  });
  assert.equal(resMid.status, 200);
  assert.equal(resMid.json.ok, true);
  assert.equal(receivedCalls[receivedCalls.length - 1].bytes.length, midBytes.length);

  const over2MiBChunked = await rawHttpRequest(`${baseUrl}/api/assistant/terminal/session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Transfer-Encoding': 'chunked',
    },
    body: JSON.stringify({ action: 'ensure', pad: 'x'.repeat(2 * 1024 * 1024 + 4096) }),
  });
  assert.equal(over2MiBChunked.status, 413);
  assert.equal(over2MiBChunked.json.ok, false);

  // 8) 500 Unexpected error from pasteImage
  forceThrowError = new Error('tmux socket unreachable');
  const resErr = await rawHttpRequest(`${baseUrl}/api/assistant/terminal/paste-image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mimeType: 'image/png',
      dataBase64: pngBytes.toString('base64'),
    }),
  });
  assert.equal(resErr.status, 500);
  assert.equal(resErr.json.ok, false);
  assert.match(resErr.json.error, /tmux socket unreachable/);
});

// ============================================================================
// 5. Frontend client helper pasteAssistantTerminalImage in public/js/api.js
// ============================================================================

test('public/js/api.js pasteAssistantTerminalImage sends JSON POST and surfaces server errors', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, mode: 'path', path: '/tmp/tp-paste/img-1.png' }),
    };
  };

  const out = await pasteAssistantTerminalImage({
    mimeType: 'image/png',
    dataBase64: 'iVBORw0KGgo=',
    filename: 'shot.png',
  });
  assert.deepEqual(out, { ok: true, mode: 'path', path: '/tmp/tp-paste/img-1.png' });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, '/api/assistant/terminal/paste-image');
  assert.equal(fetchCalls[0].init.method, 'POST');
  assert.equal(fetchCalls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(fetchCalls[0].init.body), {
    mimeType: 'image/png',
    dataBase64: 'iVBORw0KGgo=',
    filename: 'shot.png',
  });

  // Also works via api.pasteAssistantTerminalImage with default filename ''
  await api.pasteAssistantTerminalImage({ mimeType: 'image/webp', dataBase64: 'UklGRg==' });
  assert.deepEqual(JSON.parse(fetchCalls[1].init.body), {
    mimeType: 'image/webp',
    dataBase64: 'UklGRg==',
    filename: '',
  });

  // Non-2xx throws Error carrying server error message and HTTP status
  globalThis.fetch = async () => ({
    ok: false,
    status: 413,
    text: async () => JSON.stringify({ ok: false, error: 'Image payload exceeds maximum size of 24 MiB' }),
  });

  await assert.rejects(
    () => pasteAssistantTerminalImage({ mimeType: 'image/png', dataBase64: 'AAAA' }),
    (err) => err instanceof Error && err.status === 413 && /24 MiB/.test(err.message),
  );
});
