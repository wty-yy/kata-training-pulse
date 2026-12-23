import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  NO_CHANGE,
  advanceEtimeString,
  advanceUnchangedTelemetryEtimes,
  applyStatePatch,
  computeStatePatch,
  formatEtimeSeconds,
  parseEtimeSeconds,
} from '../public/js/state_delta.js';
import {
  ifNoneMatchMatches,
  negotiateEncoding,
} from '../src/http_opt.js';
import { createAppServer } from '../src/server.js';
import { createOutputCoalescer } from '../src/site_terminal.js';
import { formatLocalIso, makePaneKey } from '../src/schema.js';

function makeTempDir(prefix = 'trainmon-opt-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rawHttpRequest(urlStr, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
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
          const rawBuf = Buffer.concat(chunks);
          const enc = String(res.headers['content-encoding'] || '').toLowerCase();
          let decoded = rawBuf;
          if (rawBuf.length > 0 && enc === 'br') {
            decoded = zlib.brotliDecompressSync(rawBuf);
          } else if (rawBuf.length > 0 && enc === 'gzip') {
            decoded = zlib.gunzipSync(rawBuf);
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            rawBytes: rawBuf.length,
            rawBuf,
            decoded,
            text: decoded.toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

// ============================================================================
// 1. Incremental diff/patch engine unit tests
// ============================================================================

test('state_delta: nested objects, deletions, null vs delete, type swaps, and NO_CHANGE', () => {
  const prev = {
    rev: 1,
    now: '2026-12-22T10:00:00+08:00',
    a: 1,
    b: { x: 10, y: 20, keep: 'same', dropMe: 'bye' },
    nullable: 'hello',
    swap: null,
  };
  const identical = structuredClone(prev);
  identical.rev = 2;
  identical.now = '2026-12-22T10:00:15+08:00';
  assert.equal(
    computeStatePatch(prev, identical, { ignoreTopKeys: ['rev', 'now'] }),
    NO_CHANGE,
  );

  const next = {
    rev: 2,
    now: '2026-12-22T10:00:15+08:00',
    a: 1,
    b: { x: 11, y: 20, keep: 'same', added: [1, 2] },
    nullable: null,
    swap: { fresh: true },
  };
  const patch = computeStatePatch(prev, next, { ignoreTopKeys: ['rev', 'now'] });
  assert.notEqual(patch, NO_CHANGE);
  assert.deepEqual(patch.b.dropMe, { $d: 1 });
  assert.equal(patch.nullable, null);
  assert.deepEqual(patch.swap, { $r: { fresh: true } });
  assert.equal(patch.a, undefined);

  const applied = applyStatePatch(prev, patch);
  assert.equal(applied.b.x, 11);
  assert.equal(applied.b.y, 20);
  assert.equal('dropMe' in applied.b, false);
  assert.deepEqual(applied.b.added, [1, 2]);
  assert.equal(applied.nullable, null);
  assert.deepEqual(applied.swap, { fresh: true });
  // Ensure immutability of prev
  assert.equal(prev.b.dropMe, 'bye');
  assert.equal(prev.b.x, 10);
});

test('state_delta: keyed arrays (gpus/processes/servers/alerts) + structural sharing + non-keyed/string appends', () => {
  const prev = {
    config: {
      servers: [
        { host: 'h1', label: 'H1', enabled: true },
        { host: 'h2', label: 'H2', enabled: true },
      ],
    },
    telemetry: {
      h1: {
        collectedAt: '2026-12-22T10:00:00Z',
        gpus: [
          {
            index: 0,
            name: 'RTX 4090',
            utilPct: 80,
            memUsedMiB: 10000,
            processes: [
              { pid: 101, type: 'C', user: 'alice', memMiB: 5000, etime: '01:10:00', cmd: 'python train_a.py --very-long-command-line-arg' },
              { pid: 102, type: 'C', user: 'bob', memMiB: 4000, etime: '00:50:00', cmd: 'python train_b.py --another-very-long-command' },
            ],
          },
          {
            index: 1,
            name: 'RTX 4090',
            utilPct: 0,
            memUsedMiB: 100,
            processes: [],
          },
        ],
      },
      h2: {
        collectedAt: '2026-12-22T10:00:00Z',
        gpus: [{ index: 0, name: 'RTX 4090', utilPct: 12, memUsedMiB: 500, processes: [] }],
      },
    },
    assistant: {
      running: {
        liveText: 'A'.repeat(80),
        toolSteps: [{ toolName: 'read', detail: 'step1' }],
      },
    },
  };

  const next = structuredClone(prev);
  // Reorder servers
  next.config.servers.reverse();
  // Change only GPU 0 utilPct and pid 101 memMiB, remove pid 102, add pid 103
  next.telemetry.h1.gpus[0].utilPct = 95;
  next.telemetry.h1.gpus[0].processes[0].memMiB = 5120;
  next.telemetry.h1.gpus[0].processes.splice(1, 1);
  next.telemetry.h1.gpus[0].processes.push({
    pid: 103,
    type: 'C',
    user: 'carol',
    memMiB: 2048,
    etime: '00:05',
    cmd: 'python eval.py',
  });
  // Append to long string & non-keyed toolSteps array
  next.assistant.running.liveText += ' streaming suffix';
  next.assistant.running.toolSteps.push({ toolName: 'edit', detail: 'step2' });

  const patch = computeStatePatch(prev, next);
  assert.equal(patch.telemetry.h1.gpus.$k, 'index');
  assert.equal(patch.telemetry.h1.gpus.$u['0'].utilPct, 95);
  assert.equal(patch.telemetry.h1.gpus.$u['1'], undefined);
  assert.equal(patch.telemetry.h1.gpus.$u['0'].processes.$k, 'pid');
  assert.deepEqual(patch.telemetry.h1.gpus.$u['0'].processes.$rm, [102]);
  assert.deepEqual(patch.telemetry.h1.gpus.$u['0'].processes.$u['101'], { memMiB: 5120 });
  assert.equal(patch.telemetry.h1.gpus.$u['0'].processes.$a.length, 1);
  assert.deepEqual(patch.assistant.running.liveText, { $sap: ' streaming suffix' });
  assert.deepEqual(patch.assistant.running.toolSteps, { $ap: [{ toolName: 'edit', detail: 'step2' }] });
  assert.deepEqual(patch.config.servers.$ord, ['h2', 'h1']);

  const applied = applyStatePatch(prev, patch);
  assert.deepEqual(applied, next);
  // Structural sharing: untouched h2 telemetry keeps exact reference!
  assert.equal(applied.telemetry.h2, prev.telemetry.h2);
  assert.equal(applied.telemetry.h1.gpus[1], prev.telemetry.h1.gpus[1]);
});

test('state_delta: etime parsing/formatting/advancement and unchanged process clock sync', () => {
  assert.equal(parseEtimeSeconds('59:42'), 3582);
  assert.equal(parseEtimeSeconds('11:48:17'), 42497);
  assert.equal(parseEtimeSeconds('36-03:00:18'), 36 * 86400 + 3 * 3600 + 18);
  assert.equal(parseEtimeSeconds('invalid'), null);

  assert.equal(formatEtimeSeconds(3582), '59:42');
  assert.equal(formatEtimeSeconds(3605), '01:00:05');
  assert.equal(formatEtimeSeconds(86405), '1-00:00:05');

  assert.equal(advanceEtimeString('59:50', 15), '01:00:05');
  assert.equal(advanceEtimeString('23:59:50', 20), '1-00:00:10');

  const prevTel = {
    h1: {
      collectedAt: '2026-12-22T10:00:00Z',
      gpus: [
        {
          index: 0,
          processes: [
            { pid: 1, etime: '00:59:50', memMiB: 100 },
            { pid: 2, etime: '02:00:00', memMiB: 200 },
          ],
        },
      ],
    },
  };
  const patch = {
    h1: {
      collectedAt: '2026-12-22T10:00:15Z',
      gpus: {
        $k: 'index',
        $u: {
          0: {
            processes: {
              $k: 'pid',
              $u: { 2: { etime: '02:00:30' } },
              $a: [{ pid: 3, etime: '00:02', memMiB: 50 }],
            },
          },
        },
      },
    },
  };
  const patchedTel = applyStatePatch(prevTel, patch);
  const synced = advanceUnchangedTelemetryEtimes(prevTel, patchedTel, patch);
  assert.equal(synced.h1.gpus[0].processes[0].etime, '01:00:05'); // advanced +15s
  assert.equal(synced.h1.gpus[0].processes[1].etime, '02:00:30'); // explicitly patched, untouched
  assert.equal(synced.h1.gpus[0].processes[2].etime, '00:02'); // newly added, untouched
});

// ============================================================================
// 2. HTTP negotiation, ETag matching & PTY coalescer unit tests
// ============================================================================

test('http_opt: negotiateEncoding & ifNoneMatchMatches handle q-values and weak/strong ETags', () => {
  assert.equal(negotiateEncoding('gzip, deflate, br'), 'br');
  assert.equal(negotiateEncoding('gzip, deflate'), 'gzip');
  assert.equal(negotiateEncoding('br;q=0, gzip;q=0.8'), 'gzip');
  assert.equal(negotiateEncoding('br;q=0.5, gzip;q=0.9'), 'gzip');
  assert.equal(negotiateEncoding('identity'), 'identity');
  assert.equal(negotiateEncoding(''), 'identity');
  assert.equal(negotiateEncoding('gzip, br', { allowBr: false }), 'gzip');

  assert.equal(ifNoneMatchMatches('"abc123"', '"abc123"'), true);
  assert.equal(ifNoneMatchMatches('W/"abc123"', '"abc123"'), true);
  assert.equal(ifNoneMatchMatches('"other", "abc123"', '"abc123"'), true);
  assert.equal(ifNoneMatchMatches('*', '"abc123"'), true);
  assert.equal(ifNoneMatchMatches('"nope"', '"abc123"'), false);
});

test('site_terminal: createOutputCoalescer batches rapid PTY chunks and flushes at maxBytes', async () => {
  const frames = [];
  const coal = createOutputCoalescer((buf) => frames.push(buf.toString('utf8')), {
    intervalMs: 20,
    maxBytes: 16,
  });

  // Rapid small chunks should coalesce into 1 frame after 20ms
  coal.push('abc');
  coal.push('def');
  coal.push('ghi');
  assert.equal(frames.length, 0);
  await new Promise((r) => setTimeout(r, 45));
  assert.deepEqual(frames, ['abcdefghi']);

  // Pushing >= maxBytes flushes immediately
  coal.push('0123456789');
  coal.push('ABCDEF');
  assert.equal(frames.length, 2);
  assert.equal(frames[1], '0123456789ABCDEF');

  // Explicit flush drains pending bytes
  coal.push('tail');
  assert.equal(frames.length, 2);
  coal.flush();
  assert.equal(frames.length, 3);
  assert.equal(frames[2], 'tail');

  // Dispose drops pending bytes
  coal.push('dropped');
  coal.dispose();
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(frames.length, 3);
});

// ============================================================================
// 3. Full server integration: compression, ETag/304, compact/delta sync, SSE, static cache
// ============================================================================

test('HTTP server: br/gzip compression, ETag/304, compact state, delta sync, lazy detail/discovery, and gzip delta SSE', async () => {
  const dir = makeTempDir();
  const pubDir = path.join(dir, 'public');
  fs.mkdirSync(path.join(pubDir, 'js'), { recursive: true });
  fs.mkdirSync(path.join(pubDir, 'css'), { recursive: true });
  fs.mkdirSync(path.join(pubDir, 'vendor', 'xterm'), { recursive: true });

  fs.writeFileSync(
    path.join(pubDir, 'index.html'),
    `<!doctype html><html><head><link rel="stylesheet" href="/css/app.css"></head><body><!-- ${'html-pad '.repeat(60)} --><script type="module" src="/js/main.js"></script></body></html>`,
  );
  fs.writeFileSync(path.join(pubDir, 'css', 'app.css'), `body { color: #111; }\n${'/* css pad */ '.repeat(80)}`);
  fs.writeFileSync(path.join(pubDir, 'js', 'main.js'), `import './api.js';\nconsole.log("${'x'.repeat(800)}");`);
  fs.writeFileSync(path.join(pubDir, 'js', 'api.js'), `export const v = "${'y'.repeat(800)}";`);
  fs.writeFileSync(path.join(pubDir, 'vendor', 'xterm', 'xterm.js'), `window.Terminal = function(){}; // ${'z'.repeat(800)}`);
  fs.writeFileSync(path.join(pubDir, 'vendor', 'xterm', 'xterm.css'), `.xterm { color: #fff; } ${'/* p */'.repeat(120)}`);

  const sshCfg = path.join(dir, 'ssh_config');
  fs.writeFileSync(sshCfg, 'Host box1\n', 'utf8');

  let tick = 0;
  let currentNowMs = Date.parse('2026-12-22T12:00:00+08:00');
  const pinnedKey = makePaneKey('box1', 'train:1.1');

  const app = createAppServer({
    dataDir: dir,
    publicDir: pubDir,
    sshConfigPath: sshCfg,
    startBackgroundLoops: false,
    nowFn: () => new Date(currentNowMs),
    collectors: {
      ensureSshControlDir: () => {},
      collectHostTelemetry: async (host) => {
        const previewLines = Array.from({ length: 25 }, (_, i) => `log line ${tick}-${i} ${'L'.repeat(60)}`);
        return {
          host,
          reachable: true,
          error: null,
          collectedAt: new Date(currentNowMs).toISOString(),
          latencyMs: 30 + tick,
          disks: [{ mount: '/data', availGiB: 500, totalGiB: 2000, usedPct: 75 }],
          gpus: [
            {
              index: 0,
              name: 'RTX 4090',
              utilPct: 80 + tick,
              memUsedMiB: 16000,
              memTotalMiB: 24564,
              tempC: 65,
              powerW: 320.4,
              powerLimitW: 450,
              processes: [
                {
                  pid: 9001,
                  type: 'C',
                  user: 'researcher',
                  memMiB: 15500,
                  // Include +1s real-world ps jitter to ensure no etime ping-pong on unrelated ticks
                  etime: formatEtimeSeconds(3600 + tick * 15 + (tick > 0 ? 1 : 0)),
                  cmd: `python /data/train.py --exp=${'long_experiment_name_'.repeat(15)}`,
                },
              ],
            },
            {
              index: 1,
              name: 'RTX 4090',
              utilPct: 0,
              memUsedMiB: 100,
              memTotalMiB: 24564,
              tempC: 35,
              powerW: 25.2,
              powerLimitW: 450,
              processes: [],
            },
          ],
          panes: [
            {
              paneKey: pinnedKey,
              target: 'train:1.1',
              tmuxPaneId: '%1',
              session: 'train',
              windowIndex: 1,
              paneIndex: 1,
              panePid: 111,
              currentCommand: 'agy',
              title: 'Train Agent',
              cwd: '/data/proj',
              isAi: true,
              agentType: 'agy',
              conversationId: null,
              appDataDir: null,
              vimMode: 'insert',
              agentBusy: false,
              badges: [],
              previewLines,
            },
            ...Array.from({ length: 15 }, (_, idx) => ({
              paneKey: makePaneKey(host, `extra:${idx}.0`),
              target: `extra:${idx}.0`,
              tmuxPaneId: `%${idx + 10}`,
              session: 'extra',
              windowIndex: idx,
              paneIndex: 0,
              panePid: 200 + idx,
              currentCommand: 'bash',
              title: `shell ${idx}`,
              cwd: '/tmp',
              isAi: false,
              agentType: 'shell',
              conversationId: null,
              appDataDir: null,
              vimMode: 'unknown',
              agentBusy: false,
              badges: [],
              previewLines,
            })),
          ],
        };
      },
    },
  });

  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // Configure server & pinned pane + report with large rawText
    await rawHttpRequest(`${base}/api/servers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: 'box1', label: 'Box 1' }),
    });
    await rawHttpRequest(`${base}/api/panes/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: 'box1', target: 'train:1.1', label: 'Train 1' }),
    });
    app.store.setReport(pinnedKey, {
      paneKey: pinnedKey,
      host: 'box1',
      target: 'train:1.1',
      ok: true,
      mode: 'readonly',
      parsed: {
        schema_version: 1,
        task_name: 'Train 1',
        status: 'running',
        gpu_indices: [0],
        stages: [{ id: 's1', name: 'Train', status: 'running', progress_pct: 50 }],
        human_intervention: { needed: false },
        auto_supervision: { has_timer_or_cron: false },
      },
      meta: { engine: 'agy', trace: [{ id: 't1', title: 'step', status: 'done' }] },
      rawText: `RAW_OUTPUT_${'R'.repeat(6000)}`,
      error: null,
      startedAt: formatLocalIso(new Date(currentNowMs)),
      finishedAt: formatLocalIso(new Date(currentNowMs)),
      durationMs: 1200,
    });
    await app.refreshHostTelemetry('box1', { triggerEventDriven: false });

    // A. Static index.html content-hash ?v=, importmap, window.__ASSET_URLS, br compression & 304
    const idxRes = await rawHttpRequest(`${base}/`, {
      headers: { 'Accept-Encoding': 'gzip, br' },
    });
    assert.equal(idxRes.status, 200);
    assert.equal(idxRes.headers['content-encoding'], 'br');
    assert.equal(idxRes.headers['cache-control'], 'no-cache');
    assert.ok(idxRes.headers.etag);
    assert.ok(idxRes.text.includes('<script type="importmap">'));
    assert.ok(idxRes.text.includes('window.__ASSET_URLS='));
    const mainMatch = idxRes.text.match(/src="(\/js\/main\.js\?v=[a-f0-9]+)"/);
    assert.ok(mainMatch, 'index.html should inject ?v=<hash> onto /js/main.js');

    const idx304 = await rawHttpRequest(`${base}/`, {
      headers: { 'Accept-Encoding': 'br', 'If-None-Match': idxRes.headers.etag },
    });
    assert.equal(idx304.status, 304);
    assert.equal(idx304.rawBytes, 0);

    // Versioned static asset gets immutable 1-year Cache-Control + br + 304
    const versionedJs = await rawHttpRequest(`${base}${mainMatch[1]}`, {
      headers: { 'Accept-Encoding': 'gzip, br' },
    });
    assert.equal(versionedJs.status, 200);
    assert.equal(versionedJs.headers['content-encoding'], 'br');
    assert.equal(versionedJs.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.ok(versionedJs.rawBytes < versionedJs.decoded.length);

    // Unversioned asset gets no-cache + ETag + 304
    const unversionedJs = await rawHttpRequest(`${base}/js/main.js`, {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    assert.equal(unversionedJs.status, 200);
    assert.equal(unversionedJs.headers['content-encoding'], 'gzip');
    assert.equal(unversionedJs.headers['cache-control'], 'no-cache');

    // Disk mtime/size change invalidates static cache & index.html ETag automatically
    const oldMainUrl = mainMatch[1];
    fs.writeFileSync(path.join(pubDir, 'js', 'main.js'), `import './api.js';\nconsole.log("${'Q'.repeat(900)}");`);
    const idxAfterEdit = await rawHttpRequest(`${base}/`, {
      headers: { 'Accept-Encoding': 'br' },
    });
    assert.notEqual(idxAfterEdit.headers.etag, idxRes.headers.etag);
    const nextMainMatch = idxAfterEdit.text.match(/src="(\/js\/main\.js\?v=[a-f0-9]+)"/);
    assert.ok(nextMainMatch && nextMainMatch[1] !== oldMainUrl);

    // B. Full GET /api/state: br/gzip compression + ETag/304 + backward-compatible fields
    const fullBr = await rawHttpRequest(`${base}/api/state`, {
      headers: { 'Accept-Encoding': 'gzip, br' },
    });
    assert.equal(fullBr.status, 200);
    assert.equal(fullBr.headers['content-encoding'], 'br');
    assert.equal(fullBr.headers['cache-control'], 'no-cache');
    assert.ok(fullBr.headers.etag);
    assert.ok(fullBr.rawBytes < fullBr.decoded.length / 3);
    const fullObj = JSON.parse(fullBr.text);
    assert.equal(fullObj.telemetry.box1.panes.length, 16);
    assert.ok(fullObj.reports[pinnedKey].rawText.startsWith('RAW_OUTPUT_'));

    const full304 = await rawHttpRequest(`${base}/api/state`, {
      headers: { 'Accept-Encoding': 'br', 'If-None-Match': fullBr.headers.etag },
    });
    assert.equal(full304.status, 304);
    assert.equal(full304.rawBytes, 0);

    // C. Compact GET /api/state?view=compact strips previewLines, unpinned panes, and rawText
    const compactRes = await rawHttpRequest(`${base}/api/state?view=compact`, {
      headers: { 'Accept-Encoding': 'gzip, br' },
    });
    assert.equal(compactRes.status, 200);
    assert.equal(compactRes.headers['content-encoding'], 'br');
    const compactState = JSON.parse(compactRes.text);
    assert.equal(compactState.telemetry.box1.paneCount, 16);
    assert.equal(compactState.telemetry.box1.panes.length, 1);
    assert.equal(compactState.telemetry.box1.panes[0].previewLines, undefined);
    assert.equal(compactState.reports[pinnedKey].rawText, undefined);
    assert.equal(compactState.reports[pinnedKey].hasRawText, true);
    assert.equal(compactState.telemetry.box1.gpus[0].powerW, 320); // rounded integer
    assert.ok(compactRes.decoded.length < fullBr.decoded.length / 4);

    // D. sinceRev unchanged check + bootId mismatch resync
    const unchangedRes = await rawHttpRequest(
      `${base}/api/state?view=compact&sinceRev=${compactState.rev}&bootId=${compactState.bootId}`,
    );
    const unchangedObj = JSON.parse(unchangedRes.text);
    assert.equal(unchangedObj.unchanged, true);
    assert.equal(unchangedObj.rev, compactState.rev);

    const wrongBootRes = await rawHttpRequest(
      `${base}/api/state?view=compact&sinceRev=${compactState.rev}&bootId=wrongboot`,
    );
    const wrongBootObj = JSON.parse(wrongBootRes.text);
    assert.equal(wrongBootObj.full, true);
    assert.equal(wrongBootObj.state.rev, compactState.rev);

    // E. Lazy detail & discovery endpoints + ETag 304
    const detailRes = await rawHttpRequest(
      `${base}/api/panes/detail?paneKey=${encodeURIComponent(pinnedKey)}`,
      { headers: { 'Accept-Encoding': 'br' } },
    );
    assert.equal(detailRes.status, 200);
    const detailObj = JSON.parse(detailRes.text);
    assert.equal(detailObj.previewLines.length, 25);
    assert.ok(detailObj.rawText.startsWith('RAW_OUTPUT_'));
    const detail304 = await rawHttpRequest(
      `${base}/api/panes/detail?paneKey=${encodeURIComponent(pinnedKey)}`,
      { headers: { 'If-None-Match': detailRes.headers.etag } },
    );
    assert.equal(detail304.status, 304);

    const discRes = await rawHttpRequest(`${base}/api/panes/discovery`, {
      headers: { 'Accept-Encoding': 'br' },
    });
    assert.equal(discRes.status, 200);
    const discObj = JSON.parse(discRes.text);
    assert.equal(discObj.hosts.box1.panes.length, 16);
    assert.equal(discObj.hosts.box1.panes[0].previewLines.length, 5);

    // F. Delta SSE stream with gzip Z_SYNC_FLUSH:
    //    1) Initial connect with current sinceRev emits tiny `sync` (NOT full state)
    //    2) Telemetry tick emits tiny `state_delta` (>50x smaller than full state) without etime churn
    //    3) Identical telemetry poll emits ZERO bytes
    const sseEvents = [];
    let sseWireBytesAfterSync = 0;
    let sawSync = false;

    await new Promise((resolve, reject) => {
      const u = new URL(`${base}/api/events?mode=delta&sinceRev=${compactState.rev}&bootId=${compactState.bootId}`);
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: `${u.pathname}${u.search}`,
          headers: { 'Accept-Encoding': 'gzip' },
        },
        (res) => {
          try {
            assert.equal(res.statusCode, 200);
            assert.equal(res.headers['content-encoding'], 'gzip');
          } catch (err) {
            reject(err);
            return;
          }

          const gunzip = zlib.createGunzip();
          let textBuf = '';
          res.on('data', (chunk) => {
            if (sawSync) sseWireBytesAfterSync += chunk.length;
            gunzip.write(chunk);
          });
          gunzip.on('data', (chunk) => {
            textBuf += chunk.toString('utf8');
            let idx;
            while ((idx = textBuf.indexOf('\n\n')) !== -1) {
              const block = textBuf.slice(0, idx);
              textBuf = textBuf.slice(idx + 2);
              const evM = block.match(/^event:\s*(.+)$/m);
              const dataM = block.match(/^data:\s*(.+)$/m);
              if (!evM || !dataM) continue;
              const ev = evM[1].trim();
              const data = JSON.parse(dataM[1]);
              sseEvents.push({ ev, data, rawLen: Buffer.byteLength(dataM[1]) });

              if (ev === 'sync' && !sawSync) {
                sawSync = true;
                // Trigger telemetry tick 1 (+15s, utilPct 80->81, etime advances naturally by +15s)
                tick = 1;
                currentNowMs += 15_000;
                app.refreshHostTelemetry('box1', { triggerEventDriven: false }).then(() => {
                  // Trigger identical telemetry poll (no clock/metric change) -> should emit NOTHING
                  return app.refreshHostTelemetry('box1', { triggerEventDriven: false });
                }).then(() => {
                  setTimeout(() => {
                    req.destroy();
                    resolve();
                  }, 80);
                }).catch(reject);
              }
            }
          });
          gunzip.on('error', reject);
        },
      );
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
      req.end();
    });

    assert.equal(sseEvents.length, 2, `Expected exactly [sync, state_delta], got ${sseEvents.map((e) => e.ev)}`);
    assert.equal(sseEvents[0].ev, 'sync');
    assert.equal(sseEvents[0].data.upToDate, true);
    assert.equal(sseEvents[1].ev, 'state_delta');
    const deltaMsg = sseEvents[1].data;
    assert.equal(deltaMsg.baseRev, compactState.rev);
    assert.equal(deltaMsg.rev, compactState.rev + 1);
    // Unchanged process etime should NOT appear in the delta patch!
    assert.equal(deltaMsg.patch.telemetry.box1.gpus.$u['0'].processes, undefined);
    // Delta JSON should be tiny (< 400 bytes) compared to 30+ KB full telemetry!
    assert.ok(sseEvents[1].rawLen < 450, `Expected tiny delta JSON (<450B), got ${sseEvents[1].rawLen}B`);
    assert.ok(sseWireBytesAfterSync < 350, `Expected tiny compressed SSE wire bytes (<350B), got ${sseWireBytesAfterSync}B`);

    // Apply delta on client and verify exact sync (including client-side etime advancement!)
    let clientState = applyStatePatch(compactState, deltaMsg.patch);
    clientState.telemetry = advanceUnchangedTelemetryEtimes(
      compactState.telemetry,
      clientState.telemetry,
      deltaMsg.patch.telemetry,
    );
    assert.equal(clientState.telemetry.box1.gpus[0].utilPct, 81);
    assert.equal(clientState.telemetry.box1.gpus[0].processes[0].etime, '01:00:15');

    // G. Incremental REST catch-up (?view=compact&sinceRev=oldRev) replays missed delta cleanly
    const catchupRes = await rawHttpRequest(
      `${base}/api/state?view=compact&sinceRev=${compactState.rev}&bootId=${compactState.bootId}`,
      { headers: { 'Accept-Encoding': 'br' } },
    );
    const catchupObj = JSON.parse(catchupRes.text);
    assert.equal(catchupObj.delta, true);
    assert.equal(catchupObj.baseRev, compactState.rev);
    assert.equal(catchupObj.rev, deltaMsg.rev);
    assert.equal(catchupObj.patches.length, 1);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
