import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SENTINEL_START,
  SENTINEL_END,
  SCHEMA_VERSION,
  DEFAULT_PROMPT_TEMPLATE,
  REPORT_JSON_SCHEMA,
  formatLocalIso,
  makePaneKey,
  parsePaneKey,
  renderPrompt,
  normalizeReport,
  parseAiReport,
} from '../src/schema.js';
import {
  createStore,
  atomicWriteJson,
  readJsonSafe,
  parseSshConfig,
} from '../src/store.js';
import {
  createAppServer,
  computeAlerts,
  computeHandledAlerts,
  computeAlertBuckets,
  isReportAllCompleted,
} from '../src/server.js';

function makeTempDir(prefix = 'trainmon-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ============================================================================
// 1. schema.js unit tests
// ============================================================================

test('schema helpers: makePaneKey / parsePaneKey handle spaces and colons', () => {
  const key = makePaneKey('gpu-node-a', 'go2 rl lab3 ea:2.1');
  assert.equal(key, 'gpu-node-a::go2 rl lab3 ea:2.1');
  assert.deepEqual(parsePaneKey(key), {
    host: 'gpu-node-a',
    target: 'go2 rl lab3 ea:2.1',
  });

  const special = makePaneKey('gpu-node-c', 'dev env + monitor:1.1');
  assert.deepEqual(parsePaneKey(special), {
    host: 'gpu-node-c',
    target: 'dev env + monitor:1.1',
  });
});

test('renderPrompt replaces CURRENT_TIME_ISO, HOST, TARGET and preserves unknown placeholders', () => {
  const rendered = renderPrompt(DEFAULT_PROMPT_TEMPLATE, {
    CURRENT_TIME_ISO: '2026-12-16T18:00:00+08:00',
    HOST: 'gpu-node-a',
    TARGET: 'go2:1.4',
  });
  assert.ok(rendered.includes('2026-12-16T18:00:00+08:00'));
  assert.ok(rendered.includes('gpu-node-a'));
  assert.ok(rendered.includes('go2:1.4'));
  assert.ok(rendered.includes(SENTINEL_START));
  assert.ok(rendered.includes(SENTINEL_END));
  assert.ok(!rendered.includes('{{CURRENT_TIME_ISO}}'));
  assert.ok(!rendered.includes('{{HOST}}'));
  assert.ok(!rendered.includes('{{TARGET}}'));

  const custom = renderPrompt('Time={{CURRENT_TIME_ISO}} Keep={{UNKNOWN_VAR}}', {
    CURRENT_TIME_ISO: '2026-12-16T18:00:00+08:00',
  });
  assert.equal(custom, 'Time=2026-12-16T18:00:00+08:00 Keep={{UNKNOWN_VAR}}');
});

test('REPORT_JSON_SCHEMA has required top-level structure', () => {
  assert.equal(REPORT_JSON_SCHEMA.type, 'object');
  assert.equal(REPORT_JSON_SCHEMA.additionalProperties, false);
  for (const field of [
    'schema_version',
    'task_name',
    'status',
    'gpu_indices',
    'stages',
    'human_intervention',
    'auto_supervision',
  ]) {
    assert.ok(REPORT_JSON_SCHEMA.required.includes(field), `missing required field ${field}`);
    assert.ok(REPORT_JSON_SCHEMA.properties[field], `missing property ${field}`);
  }
});

test('parseAiReport parses clean sentinel JSON', () => {
  const payload = {
    schema_version: 1,
    reported_at: '2026-12-16T18:00:00+08:00',
    task_name: 'Go2 蒸馏/PPO',
    project: 'go2_rl_lab',
    status: 'running',
    summary: '正在运行阶段2 PPO 微调',
    gpu_indices: [1, 2],
    overall_progress_pct: 42.5,
    overall_eta_iso: '2026-12-16T23:30:00+08:00',
    overall_eta_range: '今天 23:00-24:00',
    confidence: 'high',
    metrics: {
      current_step: 1500,
      total_steps: 5000,
      unit: 'iter',
      speed: '4.2s/iter',
      key_metric: 'reward=28.4',
    },
    stages: [
      {
        id: 's1',
        name: 'Teacher PPO',
        status: 'done',
        progress_pct: 100,
        start_iso: '2026-12-16T10:00:00+08:00',
        eta_iso: '2026-12-16T15:00:00+08:00',
        duration_hours: 5,
        needs_human_after: false,
        note: '已完成',
      },
      {
        id: 's2',
        name: 'Student Distillation',
        status: 'running',
        progress_pct: 42.5,
        start_iso: '2026-12-16T15:30:00+08:00',
        eta_iso: '2026-12-16T21:00:00+08:00',
        duration_hours: 5.5,
        needs_human_after: true,
        note: '完成后需检查 sim2sim 视频',
      },
      {
        id: 's3',
        name: 'Real Eval',
        status: 'pending',
        progress_pct: 0,
        start_iso: '2026-12-16T21:30:00+08:00',
        eta_iso: '2026-12-16T23:30:00+08:00',
        duration_hours: 2,
        needs_human_after: false,
        note: '',
      },
    ],
    human_intervention: {
      needed: true,
      urgency: 'soon',
      eta_iso: '2026-12-16T21:00:00+08:00',
      eta_window: '今天 20:45-21:15',
      stage_id: 's2',
      reason: '需要确认学生策略在复杂地形的步态是否收敛',
      decision_options: ['继续下一阶段', '增加熵正则重训', '导出 ONNX 部署'],
    },
    auto_supervision: {
      has_timer_or_cron: true,
      description: '每小时 cron 自动检查训练日志',
    },
    risks_or_notes: 'GPU 温度正常',
  };

  const raw = `一些前导说明\n${SENTINEL_START}\n${JSON.stringify(payload, null, 2)}\n${SENTINEL_END}\n完成。`;
  const res = parseAiReport(raw, '2026-12-16T18:00:00+08:00');
  assert.equal(res.ok, true);
  assert.equal(res.extractMethod, 'sentinel');
  assert.equal(res.report.schema_version, SCHEMA_VERSION);
  assert.equal(res.report.task_name, 'Go2 蒸馏/PPO');
  assert.deepEqual(res.report.gpu_indices, [1, 2]);
  assert.equal(res.report.stages.length, 3);
  assert.equal(res.report.human_intervention.needed, true);
  assert.equal(res.report.human_intervention.urgency, 'soon');
  assert.deepEqual(res.report.human_intervention.decision_options, [
    '继续下一阶段',
    '增加熵正则重训',
    '导出 ONNX 部署',
  ]);
  assert.equal(res.report.auto_supervision.has_timer_or_cron, true);
});

test('parseAiReport skips prompt echo and parses wrapped-line + ANSI + bordered sentinel JSON', () => {
  const promptEcho = renderPrompt(DEFAULT_PROMPT_TEMPLATE, {
    CURRENT_TIME_ISO: '2026-12-16T18:00:00+08:00',
    HOST: 'gpu-node-a',
    TARGET: 'g1:1.1',
  });

  // Simulate terminal wrapping inside sentinels, keys, Chinese strings, ISO timestamps, booleans, and numbers
  const wrappedReply = [
    '\x1b[32m<<<TRAIN_STA\nTUS_JSON\x1b[0m',
    '│ {"schema_version":1,"task_name":"G1 Climb ',
    '│ High","project":"g1_climb","status":"run',
    '│ ning","summary":"正在执行爬坡训',
    '│ 练阶段二","gpu_indices":[3],"overall_pro',
    '│ gress_pct":67.',
    '│ 5,"overall_eta_iso":"2026-12-16T22:',
    '│ 30:00+08:00","confidence":"high","human_inter',
    '│ vention":{"needed":tr',
    '│ ue,"eta_iso":"2026-12-16T20:00:00+08:00","reason":"确认奖励',
    '│ 曲线","decision_options":["继续","调参"]},',
    '│ "auto_supervision":{"has_timer_or_cron":fa',
    '│ lse,"description":"无"},}',
    'TRAIN_STATUS_\nJSON>>>',
  ].join('\n');

  const combined = `${promptEcho}\n\n${wrappedReply}`;
  const res = parseAiReport(combined, '2026-12-16T18:00:00+08:00');
  assert.equal(res.ok, true, `Expected parse success, got error: ${res.error}`);
  assert.equal(res.extractMethod, 'sentinel');
  assert.equal(res.report.task_name, 'G1 Climb High');
  assert.equal(res.report.status, 'running');
  assert.equal(res.report.summary, '正在执行爬坡训练阶段二');
  assert.equal(res.report.overall_progress_pct, 67.5);
  assert.equal(res.report.overall_eta_iso, '2026-12-16T22:30:00+08:00');
  assert.equal(res.report.human_intervention.needed, true);
  assert.equal(res.report.human_intervention.urgency, 'soon'); // 2h from 18:00 -> soon
  assert.equal(res.report.auto_supervision.has_timer_or_cron, false);
});

test('parseAiReport parses fenced markdown JSON and balanced JSON fallback', () => {
  const fenced = [
    '好的，下面是状态汇报：',
    '```json',
    '{',
    '  "task_name": "MotionRL Sim",',
    '  "status": "in_progress",',
    '  "gpu_indices": ["GPU 0"],',
    '  "overall_progress_pct": "55%",',
    '  "stages": [{"name": "S1", "status": "completed"}, {"name": "S2", "status": "active", "eta_iso": "2026-12-17T02:00:00+08:00"}]',
    '}',
    '```',
  ].join('\n');

  const r1 = parseAiReport(fenced, '2026-12-16T18:00:00+08:00');
  assert.equal(r1.ok, true);
  assert.equal(r1.extractMethod, 'fenced');
  assert.equal(r1.report.status, 'running');
  assert.deepEqual(r1.report.gpu_indices, [0]);
  assert.equal(r1.report.overall_progress_pct, 55);
  assert.equal(r1.report.overall_eta_iso, '2026-12-17T02:00:00+08:00');
  assert.equal(r1.report.stages[0].status, 'done');
  assert.equal(r1.report.stages[0].progress_pct, 100);
  assert.equal(r1.report.stages[1].status, 'running');

  // Balanced JSON fallback without sentinels or markdown fences
  const prose = '汇报如下：{"task_name":"Getup SMP","status":"waiting_human","gpu_indices":[4,5],"summary":"等待确认"} 完毕。';
  const r2 = parseAiReport(prose, '2026-12-16T18:00:00+08:00');
  assert.equal(r2.ok, true);
  assert.equal(r2.extractMethod, 'balanced');
  assert.equal(r2.report.task_name, 'Getup SMP');
  assert.equal(r2.report.human_intervention.needed, true);
});

test('parseAiReport unwraps agy --output-format json envelopes', () => {
  const envelope = JSON.stringify({
    structured_output: {
      task_name: 'Mixed MoE v1.1.4',
      status: 'running',
      gpu_indices: [6, 7],
      overall_progress_pct: 80,
    },
  });
  const res = parseAiReport(envelope, '2026-12-16T18:00:00+08:00');
  assert.equal(res.ok, true);
  assert.equal(res.report.task_name, 'Mixed MoE v1.1.4');
  assert.deepEqual(res.report.gpu_indices, [6, 7]);
});

test('parseAiReport rejects malformed, empty, or prompt-echo-only replies cleanly', () => {
  assert.equal(parseAiReport('').ok, false);
  assert.equal(parseAiReport('   \n  ').ok, false);
  assert.equal(parseAiReport('正在检查训练状态，请稍等...').ok, false);
  assert.equal(parseAiReport(`${SENTINEL_START}\n{"task_name": "truncated" `).ok, false);

  // Prompt echo alone must NOT parse as a valid report
  const promptOnly = renderPrompt(DEFAULT_PROMPT_TEMPLATE, {
    CURRENT_TIME_ISO: '2026-12-16T18:00:00+08:00',
    HOST: 'gpu-node-a',
    TARGET: 'go2:1.4',
  });
  const echoRes = parseAiReport(promptOnly, '2026-12-16T18:00:00+08:00');
  assert.equal(echoRes.ok, false);
});

test('normalizeReport normalizes multi-stage pipeline and infers intervention ETA & urgency', () => {
  const nowIso = '2026-12-16T18:00:00+08:00';
  const norm = normalizeReport({
    task_name: 'Multi-Stage Norm',
    status: 'training',
    gpu_indices: 'cuda:2, cuda:0, 2',
    overall_progress_pct: 120, // clamps to 100
    stages: [
      { name: 'Pretrain', status: 'finished' },
      {
        id: 'finetune',
        name: 'Finetune',
        status: 'in-progress',
        progress_pct: -5, // clamps to 0
        eta_iso: '2026-12-16T18:20:00+08:00',
        needs_human_after: true,
      },
      {
        name: 'Deploy',
        status: 'queued',
        eta_iso: '2026-12-16T22:00:00+08:00',
      },
    ],
    human_intervention: {
      needed: true,
      urgency: 'none', // should upgrade based on 20min eta -> 'now'
      decision_options: '选项A；选项B\n选项C',
    },
  }, nowIso);

  assert.equal(norm.status, 'running');
  assert.deepEqual(norm.gpu_indices, [0, 2]);
  assert.equal(norm.overall_progress_pct, 100);
  assert.equal(norm.overall_eta_iso, '2026-12-16T22:00:00+08:00');
  assert.equal(norm.stages[0].status, 'done');
  assert.equal(norm.stages[0].progress_pct, 100);
  assert.equal(norm.stages[1].status, 'running');
  assert.equal(norm.stages[1].progress_pct, 0);
  assert.equal(norm.stages[2].status, 'pending');
  assert.equal(norm.human_intervention.eta_iso, '2026-12-16T18:20:00+08:00');
  assert.equal(norm.human_intervention.stage_id, 'finetune');
  assert.equal(norm.human_intervention.urgency, 'now');
  assert.deepEqual(norm.human_intervention.decision_options, ['选项A', '选项B', '选项C']);
});

// ============================================================================
// 2. store.js unit tests
// ============================================================================

test('store atomicWriteJson & readJsonSafe write cleanly without leftover temp files', () => {
  const dir = makeTempDir();
  try {
    const target = path.join(dir, 'nested', 'sample.json');
    atomicWriteJson(target, { ok: true, count: 42 });
    assert.deepEqual(readJsonSafe(target), { ok: true, count: 42 });

    const files = fs.readdirSync(path.dirname(target));
    assert.deepEqual(files, ['sample.json']);

    // Corrupted JSON returns null safely
    fs.writeFileSync(target, '{broken json', 'utf8');
    assert.equal(readJsonSafe(target), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseSshConfig parses hosts, ignores wildcards/comments, deduplicates', () => {
  const dir = makeTempDir();
  try {
    const cfgPath = path.join(dir, 'ssh_config');
    fs.writeFileSync(
      cfgPath,
      [
        '# Global defaults',
        'Host *',
        '  ServerAliveInterval 60',
        '',
        'Host gpu-node-a gpu-node-b  # GPU nodes',
        '  User researcher',
        'Host=gpu-node-c',
        '  User root',
        'Host *.internal !bastion lab-node-1',
        'Host gpu-node-a',
      ].join('\n'),
      'utf8',
    );
    const hosts = parseSshConfig(cfgPath);
    assert.deepEqual(hosts, ['gpu-node-a', 'gpu-node-b', 'gpu-node-c', 'lab-node-1']);
    assert.deepEqual(parseSshConfig(path.join(dir, 'nonexistent')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createStore starts with clean empty defaults, respects env vars, sets ssh_ctl 0700, and persists mutations across reloads', () => {
  const dir = makeTempDir();
  const sshCfg = path.join(dir, 'ssh_config');
  fs.writeFileSync(sshCfg, 'Host gpu-node-a\nHost gpu-node-b\nHost gpu-node-c\nHost extra_gpu\n', 'utf8');

  try {
    const store = createStore({ dataDir: dir, sshConfigPath: sshCfg });
    const stat = fs.statSync(store.sshCtlDir);
    assert.equal(stat.mode & 0o777, 0o700);

    const cfg = store.getConfig();
    assert.deepEqual(cfg.servers, []);
    assert.deepEqual(cfg.pinnedPanes, []);
    assert.deepEqual(store.getSshConfigHosts(), ['gpu-node-a', 'gpu-node-b', 'gpu-node-c', 'extra_gpu']);

    // Add servers & pin a pane
    store.addServer({ host: 'gpu-node-a', label: 'GPU Node A' });
    store.pinPane({ host: 'gpu-node-a', target: 'go2:1.4', label: 'Go2 PPO' });

    // Pin a pane with spaces and colons in session name on a new host
    const pinned = store.pinPane({
      host: 'extra_gpu',
      target: 'go2 rl lab3 ea:2.1',
      label: 'Space Session Test',
      autoQueryMinutes: 60,
    });
    assert.equal(pinned.pane.paneKey, 'extra_gpu::go2 rl lab3 ea:2.1');
    assert.equal(pinned.pane.autoQueryMinutes, 60);
    assert.ok(pinned.config.servers.some((s) => s.host === 'extra_gpu'));

    // Update settings & reset prompt
    store.updateSettings({ pollIntervalSec: 20, alertLeadMinutes: 45, promptTemplate: 'Custom {{HOST}}' });
    assert.equal(store.getConfig().promptTemplate, 'Custom {{HOST}}');
    store.resetPromptTemplate();
    assert.equal(store.getConfig().promptTemplate, DEFAULT_PROMPT_TEMPLATE);

    // Report & intervention persistence
    store.setReport('gpu-node-a::go2:1.4', { ok: true, mode: 'live', parsed: { status: 'running' } });
    store.setInterventionState('gpu-node-a::go2:1.4', {
      status: 'snoozed',
      snoozeUntil: '2026-12-16T19:00:00+08:00',
      note: 'Later',
      forEtaIso: '2026-12-16T21:00:00+08:00',
    });

    // Reload store from disk (via DATA_DIR / SSH_CONFIG_PATH env vars) and verify everything survived
    const prevDataDir = process.env.DATA_DIR;
    const prevSshCfg = process.env.SSH_CONFIG_PATH;
    process.env.DATA_DIR = dir;
    process.env.SSH_CONFIG_PATH = sshCfg;
    let reloaded;
    try {
      reloaded = createStore();
    } finally {
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
      if (prevSshCfg === undefined) delete process.env.SSH_CONFIG_PATH;
      else process.env.SSH_CONFIG_PATH = prevSshCfg;
    }
    assert.equal(reloaded.getConfig().pollIntervalSec, 20);
    assert.equal(reloaded.getConfig().alertLeadMinutes, 45);
    assert.ok(reloaded.getConfig().pinnedPanes.some((p) => p.paneKey === 'extra_gpu::go2 rl lab3 ea:2.1'));
    assert.equal(reloaded.getReport('gpu-node-a::go2:1.4').mode, 'live');
    assert.equal(reloaded.getState().interventionStates['gpu-node-a::go2:1.4'].status, 'snoozed');

    // Removing server removes its pinned panes too
    const removed = reloaded.removeServer('extra_gpu');
    assert.equal(removed.removed, true);
    assert.ok(!removed.config.pinnedPanes.some((p) => p.host === 'extra_gpu'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. computeAlerts & REST/SSE API contract tests (src/server.js)
// ============================================================================

test('computeAlerts emits task_failed only on status==="failed" (no false gpu_drop on idle GPU), plus host_down, intervention, and completion', () => {
  const nowIso = '2026-12-16T18:00:00+08:00';
  const nowMs = Date.parse(nowIso);

  const config = {
    alertLeadMinutes: 60,
    servers: [
      { host: 'gpu-node-a', label: 'gpu-node-a', enabled: true },
      { host: 'offline_node', label: 'Offline Node', enabled: true },
    ],
    pinnedPanes: [
      { paneKey: 'gpu-node-a::go2:1.4', host: 'gpu-node-a', target: 'go2:1.4', label: 'Go2' },
      { paneKey: 'gpu-node-a::g1:1.1', host: 'gpu-node-a', target: 'g1:1.1', label: 'G1 Climb' },
      { paneKey: 'gpu-node-a::g1:1.2', host: 'gpu-node-a', target: 'g1:1.2', label: 'G1 MoE' },
      { paneKey: 'gpu-node-a::g1:1.4', host: 'gpu-node-a', target: 'g1:1.4', label: 'G1 Failed' },
    ],
  };

  const telemetry = {
    'gpu-node-a': {
      host: 'gpu-node-a',
      reachable: true,
      collectedAt: nowIso,
      gpus: [
        { index: 0, utilPct: 0, memUsedMiB: 120, memTotalMiB: 24564, processes: [] }, // idle GPU -> NO scary gpu_drop alert!
        { index: 1, utilPct: 95, memUsedMiB: 18000, memTotalMiB: 24564, processes: [{ pid: 100 }] },
      ],
      panes: [],
    },
    offline_node: {
      host: 'offline_node',
      reachable: false,
      error: 'Connection refused',
      collectedAt: nowIso,
      gpus: [],
      panes: [],
    },
  };

  const reports = {
    // Idle bound GPU + imminent intervention + imminent completion -> NO gpu_drop OOM alert!
    'gpu-node-a::go2:1.4': {
      ok: true,
      finishedAt: nowIso,
      parsed: normalizeReport({
        task_name: 'Go2 Finishing Normally',
        status: 'running',
        gpu_indices: [0],
        overall_eta_iso: '2026-12-16T18:20:00+08:00', // within 30m + idle GPU -> calm completion info
        human_intervention: {
          needed: true,
          urgency: 'soon',
          eta_iso: '2026-12-16T18:25:00+08:00',
          reason: '需要确认蒸馏策略',
          decision_options: ['继续', '回滚'],
        },
      }, nowIso),
    },
    // Active GPU, handled intervention -> should NOT fire intervention alert
    'gpu-node-a::g1:1.1': {
      ok: true,
      finishedAt: nowIso,
      parsed: normalizeReport({
        task_name: 'G1 Handled',
        status: 'running',
        gpu_indices: [1],
        human_intervention: {
          needed: true,
          eta_iso: '2026-12-16T18:10:00+08:00',
          reason: '已处理的介入项',
        },
      }, nowIso),
    },
    // Snoozed intervention -> should NOT fire while snoozeUntil > now
    'gpu-node-a::g1:1.2': {
      ok: true,
      finishedAt: nowIso,
      parsed: normalizeReport({
        task_name: 'G1 Snoozed',
        status: 'running',
        gpu_indices: [1],
        human_intervention: {
          needed: true,
          eta_iso: '2026-12-16T18:15:00+08:00',
          reason: '推迟中',
        },
      }, nowIso),
    },
    // Explicitly failed task -> MUST fire critical task_failed alert
    'gpu-node-a::g1:1.4': {
      ok: true,
      finishedAt: nowIso,
      parsed: normalizeReport({
        task_name: 'G1 Real Crash',
        status: 'failed',
        summary: 'CUDA OOM Traceback in train.py',
        gpu_indices: [0],
      }, nowIso),
    },
  };

  const interventionStates = {
    'gpu-node-a::g1:1.1': {
      status: 'handled',
      forEtaIso: '2026-12-16T18:10:00+08:00',
    },
    'gpu-node-a::g1:1.2': {
      status: 'snoozed',
      snoozeUntil: '2026-12-16T18:30:00+08:00',
      forEtaIso: '2026-12-16T18:15:00+08:00',
    },
  };

  const alerts = computeAlerts({ config, telemetry, reports, interventionStates, nowMs });
  assert.ok(!alerts.some((a) => a.type === 'gpu_drop'), 'Must NOT emit false-alarm gpu_drop alert on idle GPU');
  assert.deepEqual(
    alerts.map((a) => `${a.type}:${a.paneKey || a.host}`),
    [
      'task_failed:gpu-node-a::g1:1.4',
      'host_down:offline_node',
      'completion:gpu-node-a::go2:1.4',
      'intervention:gpu-node-a::go2:1.4',
    ],
  );
  assert.equal(alerts[0].severity, 'critical');
  assert.equal(alerts[2].severity, 'info');
  assert.equal(alerts[3].severity, 'critical'); // 25m <= 30m
});

test('REST API endpoints: CRUD servers, spaces/colons pane pin/unpin, query lock, ack/snooze, settings, SSE', async () => {
  const dir = makeTempDir();
  const sshCfg = path.join(dir, 'ssh_config');
  fs.writeFileSync(sshCfg, 'Host gpu-node-a\nHost gpu-node-b\nHost gpu-node-c\nHost lab_box\n', 'utf8');

  let currentNowMs = Date.parse('2026-12-16T18:00:00+08:00');
  let releaseSlowQuery;
  const slowQueryGate = new Promise((resolve) => {
    releaseSlowQuery = resolve;
  });

  const app = createAppServer({
    dataDir: dir,
    sshConfigPath: sshCfg,
    startBackgroundLoops: false,
    nowFn: () => new Date(currentNowMs),
    collectors: {
      ensureSshControlDir: () => {},
      collectHostTelemetry: async (host) => ({
        host,
        reachable: true,
        error: null,
        collectedAt: formatLocalIso(new Date(currentNowMs)),
        latencyMs: 35,
        gpus: [
          { index: 0, name: 'RTX 4090', utilPct: 0, memUsedMiB: 200, memTotalMiB: 24564, tempC: 35, powerW: 20, powerLimitW: 450, processes: [] },
        ],
        panes: [
          {
            paneKey: `${host}::go2 rl lab3 ea:2.1`,
            target: 'go2 rl lab3 ea:2.1',
            tmuxPaneId: '%99',
            session: 'go2 rl lab3 ea',
            windowIndex: 2,
            paneIndex: 1,
            panePid: 1001,
            currentCommand: 'agy',
            title: 'agy',
            cwd: '/data/go2',
            isAi: true,
            agentType: 'agy',
            conversationId: '11111111-2222-3333-4444-555555555555',
            vimMode: 'insert',
            agentBusy: false,
            badges: [],
            previewLines: ['Ready'],
          },
        ],
      }),
    },
    queriers: {
      queryPaneLive: async ({ target, onProgress }) => {
        onProgress?.('正在安全注入...');
        if (target === 'slow:1.1') {
          await slowQueryGate;
        }
        const report = normalizeReport({
          task_name: `Task ${target}`,
          status: 'running',
          gpu_indices: [0],
          overall_progress_pct: 50,
          overall_eta_iso: '2026-12-16T21:00:00+08:00',
          human_intervention: {
            needed: true,
            urgency: 'soon',
            eta_iso: '2026-12-16T18:20:00+08:00',
            reason: '需人工拍板下一阶段',
            decision_options: ['继续', '停止'],
          },
        }, formatLocalIso(new Date(currentNowMs)));
        return {
          ok: true,
          mode: 'live',
          rawText: `${SENTINEL_START}\n${JSON.stringify(report)}\n${SENTINEL_END}`,
          parsed: report,
          error: null,
          startedAt: formatLocalIso(new Date(currentNowMs)),
          finishedAt: formatLocalIso(new Date(currentNowMs)),
          durationMs: 120,
        };
      },
      queryPaneReadOnly: async ({ target }) => ({
        ok: true,
        mode: 'readonly',
        rawText: '{"task_name":"RO","status":"idle"}',
        parsed: normalizeReport({ task_name: `RO ${target}`, status: 'idle' }, formatLocalIso(new Date(currentNowMs))),
        error: null,
        startedAt: formatLocalIso(new Date(currentNowMs)),
        finishedAt: formatLocalIso(new Date(currentNowMs)),
        durationMs: 50,
      }),
    },
  });

  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  const jsonFetch = async (urlPath, method = 'GET', body) => {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  try {
    // Health & initial state
    const health = await jsonFetch('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    const state0 = await jsonFetch('/api/state');
    assert.equal(state0.status, 200);
    assert.ok(state0.data.sshConfigHosts.includes('lab_box'));
    assert.equal(state0.data.config.pinnedPanes.length, 0);

    // Add & remove server
    const addSrv = await jsonFetch('/api/servers', 'POST', { host: 'lab_box', label: 'Lab Box' });
    assert.equal(addSrv.status, 200);
    assert.ok(addSrv.data.config.servers.some((s) => s.host === 'lab_box' && s.label === 'Lab Box'));

    // Pin, update, and query a pane with spaces and colons in its tmux session name
    const spaceTarget = 'go2 rl lab3 ea:2.1';
    const spaceKey = `lab_box::${spaceTarget}`;
    const pinRes = await jsonFetch('/api/panes/pin', 'POST', {
      host: 'lab_box',
      target: spaceTarget,
      label: 'Go2 Space Session',
      autoQueryMinutes: 120,
    });
    assert.equal(pinRes.status, 200);
    assert.equal(pinRes.data.pane.paneKey, spaceKey);

    const updRes = await jsonFetch('/api/panes/update', 'POST', {
      paneKey: spaceKey,
      label: 'Go2 Renamed',
      autoQueryMinutes: 60,
    });
    assert.equal(updRes.status, 200);
    assert.equal(updRes.data.pane.label, 'Go2 Renamed');
    assert.equal(updRes.data.pane.autoQueryMinutes, 60);

    // Refresh telemetry for lab_box and run sync live query -> triggers gpu_drop & intervention alerts!
    const telRes = await jsonFetch('/api/telemetry/refresh', 'POST', { host: 'lab_box' });
    assert.equal(telRes.status, 200);
    assert.equal(telRes.data.telemetry.lab_box.reachable, true);

    const queryRes = await jsonFetch('/api/query', 'POST', {
      paneKey: spaceKey,
      mode: 'live',
      sync: true,
    });
    assert.equal(queryRes.status, 200);
    assert.equal(queryRes.data.ok, true);
    assert.equal(queryRes.data.report.parsed.task_name, `Task ${spaceTarget}`);

    const stateAfterQuery = await jsonFetch('/api/state');
    assert.ok(
      !stateAfterQuery.data.alerts.some((a) => a.type === 'gpu_drop' && a.paneKey === spaceKey),
      'Idle GPU must NOT emit false-alarm gpu_drop alert',
    );
    assert.ok(
      stateAfterQuery.data.alerts.some((a) => a.type === 'intervention' && a.paneKey === spaceKey),
      'Expected intervention alert before ack/snooze',
    );

    // Snooze intervention -> alert disappears
    const snoozeRes = await jsonFetch('/api/interventions/ack', 'POST', {
      paneKey: spaceKey,
      status: 'snoozed',
      snoozeMinutes: 30,
      note: 'Checking later',
    });
    assert.equal(snoozeRes.status, 200);
    assert.ok(!snoozeRes.data.alerts.some((a) => a.type === 'intervention' && a.paneKey === spaceKey));

    // Mark handled -> stays cleared even after 40 minutes
    const handleRes = await jsonFetch('/api/interventions/ack', 'POST', {
      paneKey: spaceKey,
      status: 'handled',
      note: 'Reviewed',
    });
    assert.equal(handleRes.status, 200);
    currentNowMs += 40 * 60_000;
    const stateLater = await jsonFetch('/api/state');
    assert.ok(!stateLater.data.alerts.some((a) => a.type === 'intervention' && a.paneKey === spaceKey));

    // Per-pane concurrency lock returns 409 while a query is in flight
    const slowStart = await jsonFetch('/api/query', 'POST', {
      paneKey: 'lab_box::slow:1.1',
      mode: 'live',
    });
    assert.equal(slowStart.status, 202);
    const dupQuery = await jsonFetch('/api/query', 'POST', {
      paneKey: 'lab_box::slow:1.1',
      mode: 'live',
    });
    assert.equal(dupQuery.status, 409);
    releaseSlowQuery();

    // Update settings & reset prompt template
    const putSet = await jsonFetch('/api/settings', 'PUT', {
      pollIntervalSec: 25,
      alertLeadMinutes: 90,
      promptTemplate: 'Custom Prompt {{HOST}} {{TARGET}}',
    });
    assert.equal(putSet.status, 200);
    assert.equal(putSet.data.config.pollIntervalSec, 25);
    assert.equal(putSet.data.config.alertLeadMinutes, 90);
    assert.equal(putSet.data.config.promptTemplate, 'Custom Prompt {{HOST}} {{TARGET}}');

    const resetPrompt = await jsonFetch('/api/settings/reset-prompt', 'POST', {});
    assert.equal(resetPrompt.status, 200);
    assert.equal(resetPrompt.data.config.promptTemplate, DEFAULT_PROMPT_TEMPLATE);

    // Unpin pane & remove server
    const unpinRes = await jsonFetch('/api/panes/unpin', 'POST', { paneKey: spaceKey });
    assert.equal(unpinRes.status, 200);
    assert.equal(unpinRes.data.removed, true);

    const rmSrv = await jsonFetch('/api/servers/remove', 'POST', { host: 'lab_box' });
    assert.equal(rmSrv.status, 200);
    assert.equal(rmSrv.data.removed, true);

    // SSE stream sends initial 'state' event
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.headers.get('content-type').includes('text/event-stream'));
    const reader = sseRes.body.getReader();
    let sseBuf = '';
    while (!sseBuf.includes('event: state')) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += new TextDecoder().decode(value);
    }
    ac.abort();
    assert.ok(sseBuf.includes('event: state'));
  } finally {
    releaseSlowQuery?.();
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Shadow Fork default mode: POST /api/query, POST /api/query-all, autoQueryMinutes default to readonly and persist meta + live gpuContext', async () => {
  const dir = makeTempDir();
  const sshCfg = path.join(dir, 'ssh_config');
  fs.writeFileSync(sshCfg, 'Host gpu-node-a\nHost gpu-node-c\n', 'utf8');

  let currentNowMs = Date.parse('2026-12-16T18:35:00+08:00');
  const calls = [];

  const app = createAppServer({
    dataDir: dir,
    sshConfigPath: sshCfg,
    startBackgroundLoops: false,
    nowFn: () => new Date(currentNowMs),
    collectors: {
      ensureSshControlDir: () => {},
      collectHostTelemetry: async (host) => ({
        host,
        reachable: true,
        error: null,
        collectedAt: formatLocalIso(new Date(currentNowMs)),
        latencyMs: 40,
        disks: [{ mount: '/data', availGiB: 288, totalGiB: 7096, usedPct: 96 }],
        gpus: [
          {
            index: 0,
            name: 'RTX 4090',
            utilPct: 98,
            memUsedMiB: 20480,
            memTotalMiB: 49140,
            tempC: 58,
            powerW: 300,
            powerLimitW: 450,
            processes: [{ pid: 9001, user: 'root', memMiB: 20400, etime: '04:12:00', cmd: 'python train_boxing.py' }],
          },
        ],
        panes: [
          {
            paneKey: `${host}::motion_rl:1.1`,
            target: 'motion_rl:1.1',
            tmuxPaneId: '%160',
            session: 'motion_rl',
            windowIndex: 1,
            paneIndex: 1,
            panePid: 500,
            currentCommand: 'agy',
            title: 'agy',
            cwd: '/root/motion_rl',
            isAi: true,
            agentType: 'agy',
            conversationId: '8e51bf5c-5201-4ee3-892f-919cede41f0a',
            appDataDir: '/root/.agy2-home/.gemini/antigravity-cli',
            vimMode: 'unknown',
            agentBusy: false,
            badges: [],
            previewLines: [],
          },
        ],
      }),
    },
    queriers: {
      queryPaneLive: async (args) => {
        calls.push({ fn: 'live', target: args.target });
        return {
          ok: true,
          mode: 'live',
          rawText: '{"task_name":"LiveTask","status":"running"}',
          parsed: normalizeReport({ task_name: 'LiveTask', status: 'running' }, formatLocalIso(new Date(currentNowMs))),
          error: null,
          startedAt: formatLocalIso(new Date(currentNowMs)),
          finishedAt: formatLocalIso(new Date(currentNowMs)),
          durationMs: 100,
        };
      },
      queryPaneReadOnly: async (args) => {
        calls.push({ fn: 'readonly', target: args.target, appDataDir: args.appDataDir, gpuContext: args.gpuContext });
        return {
          ok: true,
          mode: 'readonly',
          rawText: '{"task_name":"ShadowTask","status":"running"}',
          parsed: normalizeReport({
            task_name: `Shadow ${args.target}`,
            status: 'running',
            gpu_indices: [0],
            overall_progress_pct: 72,
          }, formatLocalIso(new Date(currentNowMs))),
          meta: {
            engine: 'shadow-fork',
            sources: ['pane', 'transcript', 'swarm', 'siblings', 'gpu'],
            transcriptTurns: 28,
            swarmPosts: 16,
            siblingPanes: ['motion_rl:0.1'],
            model: 'gemini-4-carbon-low',
          },
          error: null,
          startedAt: formatLocalIso(new Date(currentNowMs)),
          finishedAt: formatLocalIso(new Date(currentNowMs)),
          durationMs: 90,
        };
      },
    },
  });

  app.store.pinPane({ host: 'gpu-node-c', target: 'motion_rl:1.1', label: 'MotionRL' });

  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  const jsonFetch = async (urlPath, method = 'GET', body) => {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  try {
    // 1. POST /api/query with NO mode -> must default to 'readonly' (Shadow Fork)
    const q1 = await jsonFetch('/api/query', 'POST', {
      paneKey: 'gpu-node-c::motion_rl:1.1',
      sync: true,
    });
    assert.equal(q1.status, 200);
    assert.equal(q1.data.ok, true);
    assert.equal(q1.data.report.mode, 'readonly');
    assert.equal(q1.data.report.meta.engine, 'shadow-fork');
    assert.deepEqual(q1.data.report.meta.sources, ['pane', 'transcript', 'swarm', 'siblings', 'gpu']);
    assert.equal(q1.data.report.meta.swarmPosts, 16);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].fn, 'readonly');
    assert.equal(calls[0].appDataDir, '/root/.agy2-home/.gemini/antigravity-cli');
    assert.equal(calls[0].gpuContext[0].processes[0].cmd, 'python train_boxing.py');

    // Verify meta is persisted on disk in state.json
    const diskState = readJsonSafe(path.join(dir, 'state.json'));
    assert.equal(diskState.reports['gpu-node-c::motion_rl:1.1'].meta.engine, 'shadow-fork');

    // 2. POST /api/query-all with NO mode -> must default to 'readonly'
    calls.length = 0;
    const qa = await jsonFetch('/api/query-all', 'POST', {
      host: 'gpu-node-c',
      sync: true,
    });
    assert.equal(qa.status, 200);
    assert.equal(qa.data.mode, 'readonly');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].fn, 'readonly');

    // 3. autoQueryMinutes background scheduler (checkAutoQueries) -> must default to 'readonly'
    calls.length = 0;
    await jsonFetch('/api/panes/update', 'POST', {
      paneKey: 'gpu-node-c::motion_rl:1.1',
      autoQueryMinutes: 60,
    });
    currentNowMs += 65 * 60_000;
    await app.checkAutoQueries();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].fn, 'readonly');

    // 4. Explicit mode: 'live' still invokes queryPaneLive and sets meta: null when absent
    calls.length = 0;
    const ql = await jsonFetch('/api/query', 'POST', {
      paneKey: 'gpu-node-c::motion_rl:1.1',
      mode: 'live',
      sync: true,
    });
    assert.equal(ql.status, 200);
    assert.equal(ql.data.report.mode, 'live');
    assert.equal(ql.data.report.meta, null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].fn, 'live');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/notify (by paneKey & host+gpu) and event-driven auto Shadow Fork (2-poll GPU idle debounce & ETA-reached one-shot)', async () => {
  const dir = makeTempDir();
  const sshCfg = path.join(dir, 'ssh_config');
  fs.writeFileSync(sshCfg, 'Host gpu-node-a\nHost gpu-node-c\n', 'utf8');

  let currentNowMs = Date.parse('2026-12-16T18:45:00+08:00');
  let gpu7Busy = true;
  const roCalls = [];

  const app = createAppServer({
    dataDir: dir,
    sshConfigPath: sshCfg,
    startBackgroundLoops: false,
    nowFn: () => new Date(currentNowMs),
    collectors: {
      ensureSshControlDir: () => {},
      collectHostTelemetry: async (host) => ({
        host,
        reachable: true,
        error: null,
        collectedAt: formatLocalIso(new Date(currentNowMs)),
        latencyMs: 30,
        disks: [{ mount: '/data', availGiB: 288, totalGiB: 7096, usedPct: 96 }],
        gpus: host === 'gpu-node-a'
          ? [
              {
                index: 7,
                name: 'RTX 4090',
                utilPct: gpu7Busy ? 92 : 0,
                memUsedMiB: gpu7Busy ? 18500 : 120,
                memTotalMiB: 24564,
                tempC: gpu7Busy ? 76 : 41,
                processes: gpu7Busy ? [{ pid: 236976, user: 'researcher', memMiB: 18400, etime: '01:00:00', cmd: 'python train.py' }] : [],
              },
            ]
          : [
              {
                index: 0,
                name: 'RTX 4090',
                utilPct: 80,
                memUsedMiB: 18000,
                memTotalMiB: 49140,
                tempC: 55,
                processes: [{ pid: 3317306, user: 'root', memMiB: 18000, etime: '02:00:00', cmd: 'python boxing.py' }],
              },
            ],
        panes: host === 'gpu-node-a'
          ? [
              {
                paneKey: 'gpu-node-a::g1:1.1',
                target: 'g1:1.1',
                tmuxPaneId: '%330',
                session: 'g1',
                windowIndex: 1,
                paneIndex: 1,
                currentCommand: 'agy',
                agentType: 'agy',
                isAi: true,
                conversationId: 'd30c1497-24d0-44e0-b473-a5367c848186',
              },
            ]
          : [
              {
                paneKey: 'gpu-node-c::motion_rl:1.1',
                target: 'motion_rl:1.1',
                tmuxPaneId: '%160',
                session: 'motion_rl',
                windowIndex: 1,
                paneIndex: 1,
                currentCommand: 'agy',
                agentType: 'agy',
                isAi: true,
                conversationId: '8e51bf5c-5201-4ee3-892f-919cede41f0a',
              },
            ],
      }),
    },
    queriers: {
      queryPaneLive: async () => {
        throw new Error('Event-driven triggers and default notify must NEVER invoke live injection!');
      },
      queryPaneReadOnly: async ({ host, target }) => {
        const key = `${host}::${target}`;
        roCalls.push(key);
        return {
          ok: true,
          mode: 'readonly',
          rawText: '{"status":"running"}',
          parsed: normalizeReport({
            task_name: key === 'gpu-node-a::g1:1.1' ? 'G1 Climb' : 'MotionSim',
            status: 'running',
            gpu_indices: key === 'gpu-node-a::g1:1.1' ? [7] : [0],
            overall_eta_iso: key === 'gpu-node-a::g1:1.1'
              ? '2026-12-16T19:05:00+08:00'
              : '2026-12-16T18:50:00+08:00',
          }, formatLocalIso(new Date(currentNowMs))),
          meta: { engine: 'shadow-fork', sources: ['pane', 'gpu'], transcriptTurns: 0, swarmPosts: 0, siblingPanes: [], model: null },
          error: null,
          startedAt: formatLocalIso(new Date(currentNowMs)),
          finishedAt: formatLocalIso(new Date(currentNowMs)),
          durationMs: 40,
        };
      },
    },
  });

  app.store.pinPane({ host: 'gpu-node-a', target: 'g1:1.1', label: 'G1 Climb' });
  app.store.pinPane({ host: 'gpu-node-c', target: 'motion_rl:1.1', label: 'MotionSim' });

  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const jsonFetch = async (urlPath, method = 'GET', body) => {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  try {
    // Seed initial reports so gpu_indices ([7] on gpu-node-a::g1:1.1, [0] on gpu-node-c::motion_rl:1.1) are known
    await jsonFetch('/api/query', 'POST', { paneKey: 'gpu-node-a::g1:1.1', sync: true });
    await jsonFetch('/api/query', 'POST', { paneKey: 'gpu-node-c::motion_rl:1.1', sync: true });
    roCalls.length = 0;

    // 1. POST /api/notify by { host, gpu } matches gpu-node-a::g1:1.1 and triggers Shadow Fork
    const n1 = await jsonFetch('/api/notify', 'POST', {
      host: 'gpu-node-a',
      gpu: 7,
      reason: 'CUDA 7 training finished',
      sync: true,
    });
    assert.equal(n1.status, 200);
    assert.equal(n1.data.ok, true);
    assert.equal(n1.data.mode, 'readonly');
    assert.deepEqual(n1.data.matched, ['gpu-node-a::g1:1.1']);
    assert.deepEqual(n1.data.started, ['gpu-node-a::g1:1.1']);
    assert.deepEqual(roCalls, ['gpu-node-a::g1:1.1']);

    // 2. POST /api/notify by paneKey matches gpu-node-c::motion_rl:1.1
    roCalls.length = 0;
    const n2 = await jsonFetch('/api/notify', 'POST', {
      paneKey: 'gpu-node-c::motion_rl:1.1',
      reason: 'Stage 2C finished',
      sync: true,
    });
    assert.equal(n2.status, 200);
    assert.deepEqual(n2.data.matched, ['gpu-node-c::motion_rl:1.1']);
    assert.deepEqual(roCalls, ['gpu-node-c::motion_rl:1.1']);

    // 3. 2-poll GPU idle debounce: busy -> idle poll #1 (no trigger) -> idle poll #2 (triggers!) -> idle poll #3 within 5m cooldown (no trigger!)
    roCalls.length = 0;
    gpu7Busy = true;
    await app.refreshHostTelemetry('gpu-node-a');
    await app.checkEventDrivenQueries();
    assert.deepEqual(roCalls, []);

    gpu7Busy = false;
    await app.refreshHostTelemetry('gpu-node-a'); // idle poll #1
    await app.checkEventDrivenQueries();
    assert.deepEqual(roCalls, [], '1st idle poll must NOT trigger before 2-poll debounce');

    await app.refreshHostTelemetry('gpu-node-a'); // idle poll #2
    await app.checkEventDrivenQueries();
    assert.deepEqual(roCalls, ['gpu-node-a::g1:1.1'], '2nd consecutive idle poll must trigger Shadow Fork');

    roCalls.length = 0;
    currentNowMs += 60_000; // +1 min (still within 5m cooldown)
    await app.refreshHostTelemetry('gpu-node-a'); // idle poll #3
    await app.checkEventDrivenQueries();
    assert.deepEqual(roCalls, [], 'Must respect 5-minute cooldown after GPU-idle auto Shadow Fork');

    // 4. ETA-reached one-shot trigger: gpu-node-c::motion_rl:1.1 has overall_eta_iso = 18:50:00+08:00
    roCalls.length = 0;
    currentNowMs = Date.parse('2026-12-16T18:52:00+08:00'); // > 18:50 + 60s
    await app.checkEventDrivenQueries();
    assert.deepEqual(roCalls, ['gpu-node-c::motion_rl:1.1'], 'Must trigger one-shot Shadow Fork once ETA + 60s passes');

    // Calling again for the exact same etaIso must NOT re-trigger
    roCalls.length = 0;
    currentNowMs += 60_000;
    await app.checkEventDrivenQueries();
    assert.deepEqual(roCalls, [], 'Must deduplicate ETA-reached trigger per exact etaIso');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store.reorderServers & POST /api/servers/reorder persist order across reload and preserve unlisted hosts', async () => {
  const dir = makeTempDir();
  const sshCfg = path.join(dir, 'ssh_config');
  fs.writeFileSync(sshCfg, 'Host gpu-node-a\nHost gpu-node-b\nHost gpu-node-c\n', 'utf8');

  const app = createAppServer({
    dataDir: dir,
    sshConfigPath: sshCfg,
    startBackgroundLoops: false,
    collectors: {
      ensureSshControlDir: () => {},
      collectHostTelemetry: async (host) => ({
        host,
        reachable: true,
        error: null,
        collectedAt: formatLocalIso(),
        latencyMs: 10,
        disks: [],
        gpus: [],
        panes: [],
      }),
    },
    queriers: {
      queryPaneLive: async () => ({ ok: false, error: 'unused' }),
      queryPaneReadOnly: async () => ({ ok: false, error: 'unused' }),
    },
  });

  app.store.addServer({ host: 'gpu-node-a', label: 'gpu-node-a' });
  app.store.addServer({ host: 'gpu-node-b', label: 'gpu-node-b' });
  app.store.addServer({ host: 'gpu-node-c', label: 'gpu-node-c' });

  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // Reject non-array hosts
    const badRes = await fetch(`${base}/api/servers/reorder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hosts: 'gpu-node-c' }),
    });
    assert.equal(badRes.status, 400);

    // Partial reorder with unknown + duplicate host -> preserves unlisted 'gpu-node-b' at end in relative order
    const okRes = await fetch(`${base}/api/servers/reorder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hosts: ['gpu-node-c', 'ghost_node', 'gpu-node-c', 'gpu-node-a'] }),
    });
    assert.equal(okRes.status, 200);
    const data = await okRes.json();
    assert.equal(data.ok, true);
    assert.deepEqual(
      data.servers.map((s) => s.host),
      ['gpu-node-c', 'gpu-node-a', 'gpu-node-b'],
    );

    // Reload store from disk and verify order persisted
    const reloaded = createStore({ dataDir: dir, sshConfigPath: sshCfg });
    assert.deepEqual(
      reloaded.getConfig().servers.map((s) => s.host),
      ['gpu-node-c', 'gpu-node-a', 'gpu-node-b'],
    );
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Webpage Manager AI (/api/assistant/*) auto-resumes conversationId across turns, handles cancel, and server persists queryStatus.trace / meta.trace', async () => {
  const dir = makeTempDir();
  const sshCfg = path.join(dir, 'ssh_config');
  fs.writeFileSync(sshCfg, 'Host gpu-node-a\n', 'utf8');

  const assistantCalls = [];
  let running = false;
  let cancelCalled = false;
  let releasePending = null;
  let restartCalled = false;

  const mockAssistant = {
    isRunning: () => running,
    async cancel() {
      cancelCalled = true;
      running = false;
      releasePending?.({ ok: false, cancelled: true, conversationId: 'conv-cancel-1', reply: '', error: 'Cancelled', durationMs: 10, toolSteps: [], touchedFrontend: false, touchedBackend: false });
    },
    async listLocalConversations() {
      return [{ conversationId: 'ext-conv-1234', title: 'Server Training ETA Dashboard', updatedAt: '2026-12-16 19:00' }];
    },
    async sendMessage({ prompt, conversationId, onEvent }) {
      if (running) {
        const err = new Error('Busy');
        err.code = 'BUSY';
        err.statusCode = 409;
        throw err;
      }
      assistantCalls.push({ prompt, conversationId });
      running = true;
      if (prompt === 'HOLD_FOR_CANCEL') {
        return new Promise((resolve) => {
          releasePending = resolve;
        });
      }
      const nextConvId = conversationId || 'agy-conv-auto-001';
      onEvent?.({ type: 'meta', conversationId: nextConvId });
      onEvent?.({ type: 'status', statusText: '正在检查文件...' });
      onEvent?.({ type: 'tool', toolName: 'read_file' });
      onEvent?.({ type: 'delta', text: `Reply to ${prompt}` });
      running = false;
      return {
        ok: true,
        cancelled: false,
        conversationId: nextConvId,
        reply: `Reply to ${prompt}`,
        error: null,
        durationMs: 42,
        toolSteps: ['read_file'],
        touchedFrontend: true,
        touchedBackend: false,
      };
    },
  };

  const traceSteps = [
    { id: 'ssh_harvest', title: 'SSH 只读采集远端上下文', status: 'done', at: formatLocalIso(), durationMs: 210, detail: '对话 10 条 · 训练终端 2 路', items: ['主窗格 go2:1.5 (180 行)'] },
    { id: 'prompt_fuse', title: '融合上下文与构造 Schema Prompt', status: 'done', at: formatLocalIso(), durationMs: 5, detail: '总输入 ~8 KB' },
    { id: 'sidecar_infer', title: '本地无头 agy 影子推理', status: 'done', at: formatLocalIso(), durationMs: 800, detail: '解析出 2 阶段 · high' },
  ];

  const app = createAppServer({
    dataDir: dir,
    sshConfigPath: sshCfg,
    startBackgroundLoops: false,
    siteAssistant: mockAssistant,
    onRestart: () => { restartCalled = true; },
    collectors: {
      ensureSshControlDir: () => {},
      collectHostTelemetry: async (host) => ({
        host,
        reachable: true,
        error: null,
        collectedAt: formatLocalIso(),
        latencyMs: 20,
        disks: [],
        gpus: [],
        panes: [{ paneKey: `${host}::go2:1.5`, target: 'go2:1.5', tmuxPaneId: '%353', currentCommand: 'agy', agentType: 'agy', isAi: true }],
      }),
    },
    queriers: {
      queryPaneLive: async () => ({ ok: false, error: 'unused' }),
      queryPaneReadOnly: async ({ onProgress }) => {
        onProgress?.({ step: 'SSH 只读采集远端上下文...', trace: traceSteps.slice(0, 1) });
        onProgress?.({ step: '本地无头 agy 影子推理...', trace: traceSteps.slice(0, 2) });
        return {
          ok: true,
          mode: 'readonly',
          rawText: '{"task_name":"Go2 Stepping Stones","status":"running"}',
          parsed: normalizeReport({ task_name: 'Go2 Stepping Stones', status: 'running' }, formatLocalIso()),
          meta: {
            engine: 'shadow-fork',
            sources: ['pane', 'transcript', 'siblings', 'gpu'],
            transcriptTurns: 10,
            swarmPosts: 0,
            siblingPanes: ['go2:0.1'],
            model: 'gemini-4-carbon-low',
            trace: traceSteps,
          },
          error: null,
          startedAt: formatLocalIso(),
          finishedAt: formatLocalIso(),
          durationMs: 1015,
        };
      },
    },
  });

  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const jsonFetch = async (urlPath, method = 'GET', body) => {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  try {
    // 1. Assistant state & localConversations
    const st0 = await jsonFetch('/api/assistant/state');
    assert.equal(st0.status, 200);
    assert.equal(st0.data.localConversations[0].conversationId, 'ext-conv-1234');

    // 2. Turn 1 (fresh session -> conversationId null -> captures 'agy-conv-auto-001')
    const m1 = await jsonFetch('/api/assistant/message', 'POST', { prompt: 'Turn 1 check', sync: true });
    assert.equal(m1.status, 200);
    assert.equal(m1.data.ok, true);
    assert.equal(assistantCalls[0].conversationId, null);

    // 3. Turn 2 on same active session -> auto-resumes 'agy-conv-auto-001'!
    const m2 = await jsonFetch('/api/assistant/message', 'POST', { prompt: 'Turn 2 follow-up', sync: true });
    assert.equal(m2.status, 200);
    assert.equal(assistantCalls[1].conversationId, 'agy-conv-auto-001');

    // Verify persisted in data/state.json
    const diskState = readJsonSafe(path.join(dir, 'state.json'));
    const activeSess = diskState.assistant.sessions.find((s) => s.id === diskState.assistant.activeSessionId);
    assert.equal(activeSess.conversationId, 'agy-conv-auto-001');
    assert.equal(activeSess.messages.length, 4); // 2 user + 2 assistant
    assert.equal(activeSess.messages[1].touchedFrontend, true);

    // 4. Create external-bound session & switch between sessions via /select
    const nExt = await jsonFetch('/api/assistant/new', 'POST', { title: 'Resumed Main', conversationId: 'ext-conv-1234' });
    assert.equal(nExt.status, 200);
    assert.equal(nExt.data.session.conversationId, 'ext-conv-1234');
    const sel = await jsonFetch('/api/assistant/select', 'POST', { sessionId: activeSess.id });
    assert.equal(sel.status, 200);
    assert.equal(sel.data.assistant.activeSessionId, activeSess.id);

    // 5. Busy 409 + cancel
    const hold = await jsonFetch('/api/assistant/message', 'POST', { prompt: 'HOLD_FOR_CANCEL' });
    assert.equal(hold.status, 202);
    const busy = await jsonFetch('/api/assistant/message', 'POST', { prompt: 'Should 409' });
    assert.equal(busy.status, 409);
    const cancel = await jsonFetch('/api/assistant/cancel', 'POST', {});
    assert.equal(cancel.status, 200);
    assert.equal(cancelCalled, true);

    // 6. Shadow Fork meta.trace persistence via /api/query
    const qTrace = await jsonFetch('/api/query', 'POST', { paneKey: 'gpu-node-a::go2:1.5', sync: true });
    assert.equal(qTrace.status, 200);
    assert.equal(qTrace.data.report.meta.trace.length, 3);
    assert.equal(qTrace.data.report.meta.trace[0].id, 'ssh_harvest');
    assert.equal(qTrace.data.report.meta.trace[0].items[0], '主窗格 go2:1.5 (180 行)');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store.reorderPinnedPanes & POST /api/panes/reorder persist Gantt task order and preserve unlisted panes', async () => {
  const dir = makeTempDir();
  const sshCfg = path.join(dir, 'ssh_config');
  fs.writeFileSync(sshCfg, 'Host gpu-node-a\nHost gpu-node-c\n', 'utf8');

  const app = createAppServer({
    dataDir: dir,
    sshConfigPath: sshCfg,
    startBackgroundLoops: false,
    collectors: {
      ensureSshControlDir: () => {},
      collectHostTelemetry: async (host) => ({ host, reachable: true, error: null, collectedAt: formatLocalIso(), latencyMs: 10, disks: [], gpus: [], panes: [] }),
    },
    queriers: {
      queryPaneLive: async () => ({ ok: false, error: 'unused' }),
      queryPaneReadOnly: async () => ({ ok: false, error: 'unused' }),
    },
  });

  app.store.pinPane({ host: 'gpu-node-a', target: 'go2:1.4', label: 'Go2 PPO' });
  app.store.pinPane({ host: 'gpu-node-a', target: 'go2:1.5', label: 'Go2 Stepping Stones' });
  app.store.pinPane({ host: 'gpu-node-a', target: 'g1:1.1', label: 'G1 Climb High' });
  app.store.pinPane({ host: 'gpu-node-a', target: 'g1:1.2', label: 'G1 Mixed MoE' });
  app.store.pinPane({ host: 'gpu-node-a', target: 'g1:1.4', label: 'G1 Getup SMP' });
  app.store.pinPane({ host: 'gpu-node-c', target: 'motion_rl:1.1', label: 'MotionRL Swarm' });

  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const bad = await fetch(`${base}/api/panes/reorder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paneKeys: 'not-an-array' }),
    });
    assert.equal(bad.status, 400);

    const ok = await fetch(`${base}/api/panes/reorder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        paneKeys: ['gpu-node-c::motion_rl:1.1', 'nonexistent::x:0.0', 'gpu-node-c::motion_rl:1.1', 'gpu-node-a::g1:1.4'],
      }),
    });
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.ok, true);
    assert.deepEqual(
      data.pinnedPanes.map((p) => p.paneKey),
      [
        'gpu-node-c::motion_rl:1.1',
        'gpu-node-a::g1:1.4',
        'gpu-node-a::go2:1.4',
        'gpu-node-a::go2:1.5',
        'gpu-node-a::g1:1.1',
        'gpu-node-a::g1:1.2',
      ],
    );

    const reloaded = createStore({ dataDir: dir, sshConfigPath: sshCfg });
    assert.equal(reloaded.getConfig().pinnedPanes[0].paneKey, 'gpu-node-c::motion_rl:1.1');
    assert.equal(reloaded.getConfig().pinnedPanes[1].paneKey, 'gpu-node-a::g1:1.4');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Webpage Manager PTY Terminal endpoints: GET /api/assistant/terminal/status & POST /api/assistant/terminal/session (ensure/new/resume)', async () => {
  const dir = makeTempDir();
  const sshCfg = path.join(dir, 'ssh_config');
  fs.writeFileSync(sshCfg, 'Host gpu-node-a\n', 'utf8');

  const termCalls = [];
  let currentConvId = null;
  let shutdownCalled = false;

  const mockTerminal = {
    getStatus: () => ({
      running: true,
      sessionName: 'trainmon_site_ai',
      paneCommand: 'agy',
      conversationId: currentConvId,
      clients: 0,
    }),
    async ensureSession(opts = {}) {
      termCalls.push({ action: 'ensure', ...opts });
      currentConvId = opts.conversationId || currentConvId || '11111111-2222-3333-4444-555555555555';
      return this.getStatus();
    },
    async restartSession(opts = {}) {
      termCalls.push({ action: opts.fresh ? 'new' : 'resume', ...opts });
      currentConvId = opts.fresh ? null : (opts.conversationId || null);
      return this.getStatus();
    },
    handleUpgrade(_req, socket) {
      socket.destroy();
    },
    shutdown() {
      shutdownCalled = true;
    },
  };

  const app = createAppServer({
    dataDir: dir,
    sshConfigPath: sshCfg,
    startBackgroundLoops: false,
    siteAssistant: {
      isRunning: () => false,
      cancel: async () => {},
      sendMessage: async () => ({ ok: true }),
      listLocalConversations: async () => [
        { conversationId: 'aaaa1111-2222-3333-4444-555555555555', title: 'Main Dashboard Chat', updatedAt: '2026-12-16T20:00' },
      ],
    },
    siteTerminal: mockTerminal,
    collectors: {
      ensureSshControlDir: () => {},
      collectHostTelemetry: async (host) => ({ host, reachable: true, error: null, collectedAt: formatLocalIso(), latencyMs: 10, disks: [], gpus: [], panes: [] }),
    },
    queriers: {
      queryPaneLive: async () => ({ ok: false, error: 'unused' }),
      queryPaneReadOnly: async () => ({ ok: false, error: 'unused' }),
    },
  });

  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const jsonFetch = async (urlPath, method = 'GET', body) => {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  try {
    // 1. GET /api/assistant/terminal/status
    const st0 = await jsonFetch('/api/assistant/terminal/status');
    assert.equal(st0.status, 200);
    assert.equal(st0.data.ok, true);
    assert.equal(st0.data.sessionName, 'trainmon_site_ai');
    assert.equal(st0.data.localConversations[0].conversationId, 'aaaa1111-2222-3333-4444-555555555555');

    // 2. POST /api/assistant/terminal/session action=ensure
    const ens = await jsonFetch('/api/assistant/terminal/session', 'POST', { action: 'ensure', cols: 110, rows: 36 });
    assert.equal(ens.status, 200);
    assert.equal(ens.data.ok, true);
    assert.equal(termCalls[0].action, 'ensure');
    assert.equal(termCalls[0].cols, 110);

    // 3. action=resume saves terminalConversationId in store
    const resumeId = 'aaaa1111-2222-3333-4444-555555555555';
    const resm = await jsonFetch('/api/assistant/terminal/session', 'POST', { action: 'resume', conversationId: resumeId });
    assert.equal(resm.status, 200);
    assert.equal(resm.data.savedConversationId, resumeId);
    assert.equal(app.store.getTerminalConversationId(), resumeId);

    // Missing conversationId on resume -> 400
    const badResm = await jsonFetch('/api/assistant/terminal/session', 'POST', { action: 'resume' });
    assert.equal(badResm.status, 400);

    // 4. action=new clears savedConversationId and requests fresh session
    const nw = await jsonFetch('/api/assistant/terminal/session', 'POST', { action: 'new' });
    assert.equal(nw.status, 200);
    assert.equal(nw.data.savedConversationId, null);
    assert.equal(app.store.getTerminalConversationId(), null);
    assert.equal(termCalls[termCalls.length - 1].action, 'new');
  } finally {
    await app.close();
    assert.equal(shutdownCalled, true, 'app.close() must call siteTerminal.shutdown()');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Completed alerts & handledAlerts queue toggling (#154/#157): computeAlerts, computeHandledAlerts, GET /api/state, and POST /api/interventions/ack', async () => {
  const nowMs = Date.parse('2026-12-17T15:30:00+08:00');
  const nowIso = '2026-12-17T15:30:00+08:00';
  const pureDoneKey = 'gpu-node-a::g1:1.4';
  const dualKey = 'gpu-node-a::go2:1.4';
  const allStagesDoneKey = 'gpu-node-a::g1:1.1';
  const runningKey = 'gpu-node-a::g1:1.2';

  const config = {
    alertLeadMinutes: 60,
    servers: [{ host: 'gpu-node-a', label: 'gpu-node-a', enabled: true }],
    pinnedPanes: [
      { paneKey: pureDoneKey, host: 'gpu-node-a', target: 'g1:1.4', label: 'g1-getup' },
      { paneKey: dualKey, host: 'gpu-node-a', target: 'go2:1.4', label: 'go2-skill4' },
      { paneKey: allStagesDoneKey, host: 'gpu-node-a', target: 'g1:1.1', label: 'g1-climb' },
      { paneKey: runningKey, host: 'gpu-node-a', target: 'g1:1.2', label: 'g1-moe' },
    ],
  };

  const telemetry = {
    'gpu-node-a': { host: 'gpu-node-a', reachable: true, collectedAt: nowIso, gpus: [], panes: [] },
  };

  const reports = {
    [pureDoneKey]: {
      finishedAt: '2026-12-17T02:25:00+08:00',
      parsed: normalizeReport(
        {
          task_name: 'g1-getup-smp v1.5 11k',
          status: 'completed',
          overall_eta_iso: '2026-12-17T02:20:00+08:00',
          summary: '11000 iter 全部完成',
          gpu_indices: [5],
          stages: [
            { id: 's1', name: '训练', status: 'done', progress_pct: 100, eta_iso: '2026-12-17T02:00:00+08:00' },
            { id: 's2', name: '收尾', status: 'done', progress_pct: 100, eta_iso: '2026-12-17T02:20:00+08:00' },
          ],
          human_intervention: { needed: false },
        },
        nowIso,
      ),
    },
    [dualKey]: {
      finishedAt: '2026-12-17T08:05:00+08:00',
      parsed: normalizeReport(
        {
          task_name: 'go2-skill4 finetune',
          status: 'completed',
          overall_eta_iso: '2026-12-17T08:03:00+08:00',
          summary: '微调与全量验收已完成，等待部署确认',
          gpu_indices: [3],
          stages: [
            { id: 's1', name: 'Stage 3', status: 'done', progress_pct: 100, eta_iso: '2026-12-17T08:03:00+08:00' },
          ],
          human_intervention: {
            needed: true,
            eta_iso: '2026-12-17T08:03:00+08:00',
            reason: '确认是否上真机',
            urgency: 'high',
          },
        },
        nowIso,
      ),
    },
    [allStagesDoneKey]: {
      finishedAt: '2026-12-17T14:55:00+08:00',
      parsed: normalizeReport(
        {
          task_name: 'g1-climb-high',
          status: 'idle',
          summary: '全阶段已收尾',
          gpu_indices: [7],
          stages: [
            { id: 's1', name: '主训练', status: 'done', progress_pct: 100, eta_iso: '2026-12-17T14:52:00+08:00' },
            { id: 's2', name: '跳过项', status: 'skipped', progress_pct: 0, eta_iso: null },
          ],
          human_intervention: { needed: false },
        },
        nowIso,
      ),
    },
    [runningKey]: {
      finishedAt: nowIso,
      parsed: normalizeReport(
        {
          task_name: 'g1-mixed-moe',
          status: 'running',
          overall_eta_iso: '2026-12-17T23:00:00+08:00',
          summary: '运行中',
          gpu_indices: [4],
          stages: [
            { id: 's1', name: '训练中', status: 'running', progress_pct: 40, eta_iso: '2026-12-17T23:00:00+08:00' },
          ],
          human_intervention: { needed: false },
        },
        nowIso,
      ),
    },
  };

  // 1. Direct unit checks on computeAlerts & computeHandledAlerts
  const alerts0 = computeAlerts({ config, telemetry, reports, interventionStates: {}, nowMs });
  const completedIds = alerts0.filter((a) => a.type === 'completed').map((a) => a.paneKey).sort();
  assert.deepEqual(completedIds, [allStagesDoneKey, pureDoneKey, dualKey].sort());
  // Zero duplicate 'completion' ("即将完成") alerts for already-completed tasks
  assert.equal(
    alerts0.filter((a) => a.type === 'completion' && [pureDoneKey, dualKey, allStagesDoneKey].includes(a.paneKey)).length,
    0,
    'Already-completed tasks must NOT emit duplicate completion alerts',
  );
  // Dual task emits both intervention and completed
  assert.ok(alerts0.some((a) => a.type === 'intervention' && a.paneKey === dualKey));
  assert.ok(alerts0.some((a) => a.type === 'completed' && a.paneKey === dualKey));
  // Running task does not emit completed
  assert.ok(!alerts0.some((a) => a.type === 'completed' && a.paneKey === runningKey));
  // Initial handledAlerts is empty
  const handled0 = computeHandledAlerts({ config, telemetry, reports, interventionStates: {}, nowMs });
  assert.equal(handled0.length, 0);

  // 2. Full REST contract test via createAppServer (GET /api/state + POST /api/interventions/ack)
  const dir = makeTempDir();
  const sshCfg = path.join(dir, 'ssh_config');
  fs.writeFileSync(sshCfg, 'Host gpu-node-a\n', 'utf8');

  let currentNowMs = nowMs;
  const app = createAppServer({
    dataDir: dir,
    sshConfigPath: sshCfg,
    startBackgroundLoops: false,
    nowFn: () => new Date(currentNowMs),
    collectors: {
      ensureSshControlDir: () => {},
      collectHostTelemetry: async (host) => telemetry[host] || { host, reachable: true, collectedAt: nowIso, gpus: [], panes: [] },
    },
    queriers: {
      queryPaneLive: async () => ({ ok: false, error: 'unused' }),
      queryPaneReadOnly: async () => ({ ok: false, error: 'unused' }),
    },
  });

  // Seed test panes and reports directly into store for the test panes
  for (const pane of config.pinnedPanes) {
    app.store.pinPane({ host: pane.host, target: pane.target, label: pane.label });
  }
  for (const [pk, env] of Object.entries(reports)) {
    app.store.setReport(pk, env);
  }

  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const jsonFetch = async (urlPath, method = 'GET', body) => {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  try {
    const s0 = await jsonFetch('/api/state');
    assert.equal(s0.status, 200);
    assert.ok(Array.isArray(s0.data.handledAlerts), 'GET /api/state must expose handledAlerts array');
    assert.ok(s0.data.alerts.some((a) => a.type === 'completed' && a.paneKey === pureDoneKey));
    assert.ok(s0.data.alerts.some((a) => a.type === 'intervention' && a.paneKey === dualKey));
    assert.equal(s0.data.handledAlerts.length, 0);

    // Ack pure completed task (human_intervention.needed === false) -> moves alerts -> handledAlerts
    const ackDone = await jsonFetch('/api/interventions/ack', 'POST', {
      paneKey: pureDoneKey,
      status: 'handled',
      note: '已查看完成结果',
    });
    assert.equal(ackDone.status, 200);
    assert.equal(ackDone.data.ok, true);
    assert.ok(Array.isArray(ackDone.data.handledAlerts));
    assert.ok(!ackDone.data.alerts.some((a) => a.paneKey === pureDoneKey && a.type === 'completed'));
    const hPure = ackDone.data.handledAlerts.find((a) => a.paneKey === pureDoneKey && a.type === 'completed');
    assert.ok(hPure, 'Pure completed pane should appear in handledAlerts after ack');
    assert.ok(hPure.handledAt, 'handledAlert should include handledAt timestamp');
    assert.equal(hPure.note, '已查看完成结果');

    // Ack dual intervention+completed task -> moves both alerts -> handledAlerts
    const ackDual = await jsonFetch('/api/interventions/ack', 'POST', {
      paneKey: dualKey,
      status: 'handled',
    });
    assert.equal(ackDual.status, 200);
    assert.ok(!ackDual.data.alerts.some((a) => a.paneKey === dualKey));
    assert.ok(ackDual.data.handledAlerts.some((a) => a.paneKey === dualKey && a.type === 'intervention'));
    assert.ok(ackDual.data.handledAlerts.some((a) => a.paneKey === dualKey && a.type === 'completed'));

    // Verify GET /api/state reflects moved items
    const sHandled = await jsonFetch('/api/state');
    assert.ok(!sHandled.data.alerts.some((a) => a.paneKey === pureDoneKey));
    assert.ok(sHandled.data.handledAlerts.some((a) => a.paneKey === pureDoneKey && a.type === 'completed'));

    // Reopen pure completed task (status: 'open') -> moves right back from handledAlerts -> alerts
    const reopenDone = await jsonFetch('/api/interventions/ack', 'POST', {
      paneKey: pureDoneKey,
      status: 'open',
    });
    assert.equal(reopenDone.status, 200);
    assert.ok(reopenDone.data.alerts.some((a) => a.paneKey === pureDoneKey && a.type === 'completed'));
    assert.ok(!reopenDone.data.handledAlerts.some((a) => a.paneKey === pureDoneKey));

    // Snooze pure completed task -> suppresses until snooze expires
    const snoozeDone = await jsonFetch('/api/interventions/ack', 'POST', {
      paneKey: pureDoneKey,
      status: 'snoozed',
      snoozeMinutes: 20,
    });
    assert.equal(snoozeDone.status, 200);
    assert.ok(!snoozeDone.data.alerts.some((a) => a.paneKey === pureDoneKey && a.type === 'completed'));
    currentNowMs += 25 * 60_000;
    const sAfterSnooze = await jsonFetch('/api/state');
    assert.ok(sAfterSnooze.data.alerts.some((a) => a.paneKey === pureDoneKey && a.type === 'completed'));
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/query-all (mode=readonly) runs same-host panes concurrently in parallel while mode=live stays serialized per host (#189)', async () => {
  const dir = makeTempDir();
  const sshCfg = path.join(dir, 'ssh_config');
  fs.writeFileSync(sshCfg, 'Host gpu-node-a\nHost gpu-node-c\n', 'utf8');

  const nowIso = '2026-12-18T00:18:00+08:00';
  let roInFlightSameHost = 0;
  let roMaxSameHost = 0;
  let roTotalInFlight = 0;
  let roMaxTotal = 0;
  const roResolvers = [];

  let liveInFlightSameHost = 0;
  let liveMaxSameHost = 0;
  const liveStarted = [];

  const app = createAppServer({
    dataDir: dir,
    sshConfigPath: sshCfg,
    startBackgroundLoops: false,
    nowFn: () => new Date(Date.parse(nowIso)),
    collectors: {
      ensureSshControlDir: () => {},
      collectHostTelemetry: async (host) => ({
        host,
        reachable: true,
        error: null,
        collectedAt: nowIso,
        latencyMs: 20,
        disks: [],
        gpus: [],
        panes: [],
      }),
    },
    queriers: {
      queryPaneReadOnly: async ({ host, target }) => {
        roTotalInFlight += 1;
        roMaxTotal = Math.max(roMaxTotal, roTotalInFlight);
        if (host === 'gpu-node-a') {
          roInFlightSameHost += 1;
          roMaxSameHost = Math.max(roMaxSameHost, roInFlightSameHost);
        }
        await new Promise((resolve) => roResolvers.push(resolve));
        roTotalInFlight -= 1;
        if (host === 'gpu-node-a') roInFlightSameHost -= 1;
        return {
          ok: true,
          mode: 'readonly',
          rawText: '{}',
          parsed: normalizeReport({ task_name: `RO ${host}/${target}`, status: 'running' }, nowIso),
          meta: { engine: 'shadow-fork', sources: ['pane'] },
          error: null,
          startedAt: nowIso,
          finishedAt: nowIso,
        };
      },
      queryPaneLive: async ({ host, target }) => {
        liveStarted.push(`${host}::${target}`);
        if (host === 'gpu-node-a') {
          liveInFlightSameHost += 1;
          liveMaxSameHost = Math.max(liveMaxSameHost, liveInFlightSameHost);
        }
        await new Promise((r) => setTimeout(r, 25));
        if (host === 'gpu-node-a') liveInFlightSameHost -= 1;
        return {
          ok: true,
          mode: 'live',
          rawText: '{}',
          parsed: normalizeReport({ task_name: `LIVE ${host}/${target}`, status: 'running' }, nowIso),
          error: null,
          startedAt: nowIso,
          finishedAt: nowIso,
        };
      },
    },
  });

  // Replace seeded panes with 3 panes on gpu-node-a + 1 pane on gpu-node-c
  const seeded = app.store.getConfig().pinnedPanes.map((p) => p.paneKey);
  for (const pk of seeded) app.store.unpinPane(pk);
  app.store.pinPane({ host: 'gpu-node-a', target: 'p1:1.1', label: 'p1' });
  app.store.pinPane({ host: 'gpu-node-a', target: 'p2:1.2', label: 'p2' });
  app.store.pinPane({ host: 'gpu-node-a', target: 'p3:1.3', label: 'p3' });
  app.store.pinPane({ host: 'gpu-node-c', target: 'h1:1.1', label: 'h1' });

  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const jsonFetch = async (urlPath, method = 'GET', body) => {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  try {
    // 1. Default readonly POST /api/query-all launches all 4 panes (including 3 on gpu-node-a) simultaneously!
    const roRes = await jsonFetch('/api/query-all', 'POST', {});
    assert.equal(roRes.status, 202);
    assert.equal(roRes.data.ok, true);
    assert.equal(roRes.data.queuedPaneKeys.length, 4);

    // All 4 panes must ALREADY be marked state="running" immediately upon 202 return
    const stMid = await jsonFetch('/api/state');
    for (const pk of roRes.data.queuedPaneKeys) {
      assert.equal(stMid.data.queryStatus[pk]?.state, 'running', `Expected ${pk} running immediately on 202`);
    }

    // Wait a tick for all 4 async mock queriers to enter in-flight state simultaneously
    const deadline = Date.now() + 2000;
    while (roResolvers.length < 4 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(roResolvers.length, 4, 'All 4 readonly queries must be in-flight simultaneously');
    assert.ok(roMaxSameHost >= 3, `Expected >=3 same-host concurrent readonly queries, got ${roMaxSameHost}`);
    assert.equal(roMaxTotal, 4, `Expected 4 total concurrent readonly queries, got ${roMaxTotal}`);

    // Release all 4 parallel readonly queries & wait for completion
    while (roResolvers.length > 0) roResolvers.shift()();
    const doneDeadline = Date.now() + 2000;
    while (Date.now() < doneDeadline) {
      const s = await jsonFetch('/api/state');
      if (roRes.data.queuedPaneKeys.every((pk) => s.data.queryStatus[pk]?.state !== 'running')) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    // 2. Legacy mode="live" must still serialize same-host panes (max concurrency === 1 on gpu-node-a)
    const liveRes = await jsonFetch('/api/query-all', 'POST', { mode: 'live' });
    assert.equal(liveRes.status, 202);
    const liveDeadline = Date.now() + 3000;
    while (Date.now() < liveDeadline) {
      const s = await jsonFetch('/api/state');
      if (liveStarted.length === 4 && liveRes.data.queuedPaneKeys.every((pk) => s.data.queryStatus[pk]?.state !== 'running')) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(liveStarted.length, 4);
    assert.equal(liveMaxSameHost, 1, `Legacy live mode must serialize same-host panes, got max=${liveMaxSameHost}`);
  } finally {
    while (roResolvers.length > 0) roResolvers.shift()();
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scoped sub-tasks: makePaneKey/parsePaneKey, store persistence, query args, and /api/notify gpu/target routing', async () => {
  const key = makePaneKey('gpu-node-a', 'g1:1.4', 'gpu4-symcnn');
  assert.equal(key, 'gpu-node-a::g1:1.4#gpu4-symcnn');
  assert.deepEqual(parsePaneKey(key), {
    host: 'gpu-node-a',
    target: 'g1:1.4',
    taskId: 'gpu4-symcnn',
  });

  const dir = makeTempDir();
  const seenQueryArgs = [];
  const app = createAppServer({
    dataDir: dir,
    startBackgroundLoops: false,
    collectors: {
      collectHostTelemetry: async (host) => ({
        host,
        reachable: true,
        error: null,
        collectedAt: '2026-12-18T11:40:00+08:00',
        latencyMs: 5,
        disks: [],
        gpus: [
          { index: 2, name: 'RTX 4090', utilPct: 80, memUsedMiB: 16800, memTotalMiB: 24564, tempC: 60, processes: [] },
          { index: 4, name: 'RTX 4090', utilPct: 90, memUsedMiB: 17700, memTotalMiB: 24564, tempC: 65, processes: [] },
        ],
        panes: [
          {
            paneKey: 'gpu-node-a::g1:1.4',
            target: 'g1:1.4',
            tmuxPaneId: '%333',
            currentCommand: 'agy',
            isAi: true,
            agentType: 'agy',
            conversationId: 'conv-shared',
            appDataDir: '/tmp/.gemini/antigravity-cli',
          },
        ],
      }),
    },
    queriers: {
      queryPaneReadOnly: async (args) => {
        seenQueryArgs.push(args);
        const gpu = Array.isArray(args.gpuHints) && args.gpuHints.length > 0 ? args.gpuHints : [0];
        return {
          ok: true,
          mode: 'readonly',
          rawText: '{}',
          parsed: {
            schema_version: 1,
            reported_at: '2026-12-18T11:40:05+08:00',
            task_name: args.taskLabel || args.target,
            project: 'g1_rl_lab',
            status: 'running',
            summary: `running on GPU ${gpu.join(',')}`,
            gpu_indices: gpu,
            overall_progress_pct: 10,
            overall_eta_iso: null,
            overall_eta_range: null,
            confidence: 'high',
            metrics: { current_step: 10, total_steps: 5000, unit: 'iter', speed: null, key_metric: null },
            stages: [],
            human_intervention: { needed: false, urgency: 'none', eta_iso: null, eta_window: null, stage_id: null, reason: '', decision_options: [] },
            auto_supervision: { has_timer_or_cron: false, description: '' },
            risks_or_notes: '',
          },
          meta: { engine: 'shadow-fork', sources: ['pane', 'gpu'], trace: [] },
          error: null,
          startedAt: '2026-12-18T11:40:00+08:00',
          finishedAt: '2026-12-18T11:40:05+08:00',
          durationMs: 10,
        };
      },
      queryPaneLive: async () => ({ ok: false, error: 'unused' }),
    },
  });

  try {
    const addr = await app.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${addr.port}`;
    const jsonFetch = async (urlPath, method = 'GET', body = null) => {
      const res = await fetch(`${base}${urlPath}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, data: await res.json() };
    };

    // Unpin seeded g1:1.4 and pin two independent single-GPU tasks sharing g1:1.4
    await jsonFetch('/api/panes/unpin', 'POST', { paneKey: 'gpu-node-a::g1:1.4' });
    const p4 = await jsonFetch('/api/panes/pin', 'POST', {
      host: 'gpu-node-a',
      target: 'g1:1.4',
      taskId: 'gpu4-symcnn',
      label: 'G1 Skill-MoE SymCNN',
      gpuHints: [4],
      trainTarget: 'g1:2.2',
      taskScope: 'Only GPU 4 SymCNN',
    });
    const p2 = await jsonFetch('/api/panes/pin', 'POST', {
      host: 'gpu-node-a',
      target: 'g1:1.4',
      taskId: 'gpu2-smf',
      label: 'G1 Skill-MoE SymMapFormer',
      gpuHints: [2],
      trainTarget: 'g1:2.3',
      taskScope: 'Only GPU 2 SymMapFormer',
    });
    assert.equal(p4.status, 200);
    assert.equal(p2.status, 200);
    assert.equal(p4.data.pane.paneKey, 'gpu-node-a::g1:1.4#gpu4-symcnn');
    assert.equal(p2.data.pane.paneKey, 'gpu-node-a::g1:1.4#gpu2-smf');

    // Verify persistence across store reload
    const reloaded = createStore({ dataDir: dir });
    const reloadedP4 = reloaded.getConfig().pinnedPanes.find((x) => x.paneKey === 'gpu-node-a::g1:1.4#gpu4-symcnn');
    assert.deepEqual(reloadedP4.gpuHints, [4]);
    assert.equal(reloadedP4.trainTarget, 'g1:2.2');
    assert.equal(reloadedP4.taskScope, 'Only GPU 4 SymCNN');

    // Notify by gpu=2 should match ONLY the GPU 2 sub-task (even before any report exists!)
    const notifyGpu2 = await jsonFetch('/api/notify', 'POST', { host: 'gpu-node-a', gpu: 2, sync: true });
    assert.equal(notifyGpu2.status, 200);
    assert.deepEqual(notifyGpu2.data.matched, ['gpu-node-a::g1:1.4#gpu2-smf']);
    assert.equal(seenQueryArgs.length, 1);
    assert.equal(seenQueryArgs[0].target, 'g1:1.4');
    assert.equal(seenQueryArgs[0].tmuxPaneId, '%333');
    assert.equal(seenQueryArgs[0].conversationId, 'conv-shared');
    assert.deepEqual(seenQueryArgs[0].gpuHints, [2]);
    assert.equal(seenQueryArgs[0].trainTarget, 'g1:2.3');

    // Notify by host+target=g1:1.4 should match BOTH split sub-tasks
    const notifyTarget = await jsonFetch('/api/notify', 'POST', { host: 'gpu-node-a', target: 'g1:1.4', sync: true });
    assert.equal(notifyTarget.status, 200);
    assert.deepEqual(notifyTarget.data.matched.sort(), [
      'gpu-node-a::g1:1.4#gpu2-smf',
      'gpu-node-a::g1:1.4#gpu4-symcnn',
    ]);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeReport sanitizes bogus past overall_eta_iso on running tasks (#203)', () => {
  const reportedIso = '2026-12-18T13:10:00+08:00';

  // Case A: running task whose overall_eta_iso is stuck at a past finished stage while active/pending stages have eta_iso: null
  const rInit = normalizeReport(
    {
      task_name: 'go2-stage2-init',
      status: 'running',
      reported_at: reportedIso,
      overall_eta_iso: '2026-12-18T12:12:00+08:00',
      stages: [
        { id: 's1b', name: 'Stage 1B', status: 'done', progress_pct: 100, eta_iso: '2026-12-18T12:12:00+08:00' },
        { id: 's2', name: 'Stage 2', status: 'running', progress_pct: 0, eta_iso: null },
        { id: 's3', name: 'Stage 3', status: 'pending', progress_pct: 0, eta_iso: null },
      ],
    },
    reportedIso,
  );
  assert.equal(rInit.overall_eta_iso, null, 'Must clear bogus past overall_eta_iso when active/pending stages have null ETA');

  // Case B: running task whose overall_eta_iso is earlier than a non-done stage ETA -> promote to max non-done stage ETA
  const rPromote = normalizeReport(
    {
      task_name: 'go2-promote-eta',
      status: 'running',
      reported_at: reportedIso,
      overall_eta_iso: '2026-12-18T15:00:00+08:00',
      stages: [
        { id: 's1', name: 'Stage 1', status: 'done', progress_pct: 100, eta_iso: '2026-12-18T12:00:00+08:00' },
        { id: 's2', name: 'Stage 2', status: 'running', progress_pct: 30, eta_iso: '2026-12-18T18:30:00+08:00' },
        { id: 's3', name: 'Stage 3', status: 'pending', progress_pct: 0, eta_iso: '2026-12-18T22:00:00+08:00' },
      ],
    },
    reportedIso,
  );
  assert.equal(rPromote.overall_eta_iso, '2026-12-18T22:00:00+08:00', 'Must promote overall_eta_iso to max non-done stage ETA');

  // Case C: running task with null overall_eta_iso + done past stage + null running stage -> stays null (never falls back to done stage!)
  const rNoFallbackDone = normalizeReport(
    {
      task_name: 'go2-no-done-fallback',
      status: 'running',
      reported_at: reportedIso,
      overall_eta_iso: null,
      stages: [
        { id: 's1', name: 'Stage 1', status: 'done', progress_pct: 100, eta_iso: '2026-12-18T12:00:00+08:00' },
        { id: 's2', name: 'Stage 2', status: 'running', progress_pct: 0, eta_iso: null },
      ],
    },
    reportedIso,
  );
  assert.equal(rNoFallbackDone.overall_eta_iso, null, 'Running task must NOT fall back to finished stage past ETA');

  // Case D: completed task preserves historical overall_eta_iso untouched
  const rCompleted = normalizeReport(
    {
      task_name: 'go2-completed',
      status: 'completed',
      reported_at: reportedIso,
      overall_eta_iso: '2026-12-18T12:12:00+08:00',
      stages: [
        { id: 's1', name: 'Stage 1', status: 'done', progress_pct: 100, eta_iso: '2026-12-18T12:12:00+08:00' },
      ],
    },
    reportedIso,
  );
  assert.equal(rCompleted.overall_eta_iso, '2026-12-18T12:12:00+08:00', 'Completed task must preserve historical completion ETA');
});

test('checkEventDrivenQueries auto-refreshes overdue (eta_overdue) and initializing (eta: null / 0 iter) running tasks with cooldowns (#203)', async () => {
  const dir = makeTempDir();
  const sshCfg = path.join(dir, 'ssh_config');
  fs.writeFileSync(sshCfg, 'Host gpu-node-a\n', 'utf8');

  let currentNowMs = Date.parse('2026-12-18T13:10:00+08:00');
  const roCalls = [];

  const overdueKey = 'gpu-node-a::go2:1.4';
  const initNullKey = 'gpu-node-a::go2:1.5';
  const initZeroKey = 'gpu-node-a::g1:1.2';

  const app = createAppServer({
    dataDir: dir,
    sshConfigPath: sshCfg,
    startBackgroundLoops: false,
    nowFn: () => new Date(currentNowMs),
    overdueRecheckMs: 30 * 60_000,
    overdueCooldownMs: 30 * 60_000,
    initRecheckMs: 5 * 60_000,
    initCooldownMs: 15 * 60_000,
    collectors: {
      ensureSshControlDir: () => {},
      collectHostTelemetry: async (host) => ({
        host,
        reachable: true,
        error: null,
        collectedAt: formatLocalIso(new Date(currentNowMs)),
        latencyMs: 15,
        disks: [],
        gpus: [],
        panes: [],
      }),
    },
    queriers: {
      queryPaneLive: async () => ({ ok: false, error: 'unused' }),
      queryPaneReadOnly: async ({ host, target }) => {
        const pk = `${host}::${target}`;
        roCalls.push({ paneKey: pk, at: currentNowMs });
        const prev = app.store.getReports()[pk];
        return {
          ok: true,
          mode: 'readonly',
          rawText: '{}',
          parsed: prev.parsed,
          meta: { engine: 'shadow-fork', sources: ['pane'] },
          error: null,
          startedAt: formatLocalIso(new Date(currentNowMs)),
          finishedAt: formatLocalIso(new Date(currentNowMs)),
        };
      },
    },
  });

  // Replace seeded panes with our 3 test panes on gpu-node-a
  for (const p of app.store.getConfig().pinnedPanes.map((x) => x.paneKey)) {
    app.store.unpinPane(p);
  }
  app.store.pinPane({ host: 'gpu-node-a', target: 'go2:1.4', label: 'overdue' });
  app.store.pinPane({ host: 'gpu-node-a', target: 'go2:1.5', label: 'init-null' });
  app.store.pinPane({ host: 'gpu-node-a', target: 'g1:1.2', label: 'init-zero' });

  // 1. Overdue task queried AFTER ETA already passed (queriedAt = 13:05 >= eta = 12:30)
  app.store.setReport(overdueKey, {
    ok: true,
    mode: 'readonly',
    finishedAt: '2026-12-18T13:05:00+08:00',
    parsed: {
      task_name: 'Overdue Task',
      status: 'running',
      reported_at: '2026-12-18T13:05:00+08:00',
      overall_eta_iso: '2026-12-18T12:30:00+08:00',
      metrics: { current_step: 4800, total_steps: 5000, unit: 'iter', speed: '10 s/iter' },
      stages: [{ id: 's1', name: 'Train', status: 'running', progress_pct: 96, eta_iso: '2026-12-18T12:30:00+08:00' }],
    },
  });

  // 2. Initializing task with overall_eta_iso: null (queriedAt = 13:08)
  app.store.setReport(initNullKey, {
    ok: true,
    mode: 'readonly',
    finishedAt: '2026-12-18T13:08:00+08:00',
    parsed: {
      task_name: 'Init Null ETA',
      status: 'running',
      reported_at: '2026-12-18T13:08:00+08:00',
      overall_eta_iso: null,
      metrics: { current_step: 10, total_steps: 5000, unit: 'iter', speed: '待采样' },
      stages: [{ id: 's2', name: 'Stage 2', status: 'running', progress_pct: 0, eta_iso: null }],
    },
  });

  // 3. Initializing task with current_step === 0 & speed "初始化中" even though future ETA exists (queriedAt = 13:08)
  app.store.setReport(initZeroKey, {
    ok: true,
    mode: 'readonly',
    finishedAt: '2026-12-18T13:08:00+08:00',
    parsed: {
      task_name: 'Init Zero Iter',
      status: 'running',
      reported_at: '2026-12-18T13:08:00+08:00',
      overall_eta_iso: '2026-12-18T20:00:00+08:00',
      metrics: { current_step: 0, total_steps: 5000, unit: 'iter', speed: '初始化中 (etime 20s)' },
      stages: [{ id: 's1', name: 'Stage 1', status: 'running', progress_pct: 0, eta_iso: '2026-12-18T20:00:00+08:00' }],
    },
  });

  try {
    // At 13:10: overdue queried 5m ago (<30m), init tasks queried 2m ago (<5m) -> NONE should fire
    await app.checkEventDrivenQueries();
    assert.deepEqual(roCalls, [], 'No trigger should fire before recheck intervals');

    // At 13:14: init tasks queried 6m ago (>=5m) -> BOTH initNullKey and initZeroKey fire! Overdue still <30m
    currentNowMs = Date.parse('2026-12-18T13:14:00+08:00');
    await app.checkEventDrivenQueries();
    assert.deepEqual(
      roCalls.map((c) => c.paneKey).sort(),
      [initZeroKey, initNullKey].sort(),
      'Both initializing tasks (null ETA and 0 iter 初始化中) must trigger after initRecheckMs',
    );

    // At 13:20 (+6m after 13:14 refresh, still within 15m initCooldownMs) -> init tasks must NOT fire again!
    roCalls.length = 0;
    currentNowMs = Date.parse('2026-12-18T13:20:00+08:00');
    await app.checkEventDrivenQueries();
    assert.deepEqual(roCalls, [], 'Must respect initCooldownMs (15m) after initializing refresh');

    // At 13:36 (31m after 13:05 overdue query -> >=30m overdueRecheckMs; 22m after 13:14 -> >=15m initCooldownMs)
    roCalls.length = 0;
    currentNowMs = Date.parse('2026-12-18T13:36:00+08:00');
    await app.checkEventDrivenQueries();
    assert.ok(
      roCalls.some((c) => c.paneKey === overdueKey),
      `Overdue task (queriedAt >= etaMs) must trigger eta_overdue refresh after 30m: got ${JSON.stringify(roCalls)}`,
    );

    // At 13:45 (9m after 13:36 overdue refresh, within 30m overdueCooldownMs) -> overdueKey must NOT re-trigger!
    roCalls.length = 0;
    currentNowMs = Date.parse('2026-12-18T13:45:00+08:00');
    await app.checkEventDrivenQueries();
    assert.ok(
      !roCalls.some((c) => c.paneKey === overdueKey),
      'Must respect overdueCooldownMs (30m) after overdue refresh',
    );
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeReport downgrades completed with non-done stages, caps progress < 100, and sanitizes past overall_eta_iso', () => {
  // Case A: go2:1.4 bug — completed with trailing pending eval stage + timer, past overall_eta_iso & 100% progress
  const go2 = normalizeReport(
    {
      task_name: 'go2-skill-moe-finetune',
      status: 'completed',
      reported_at: '2026-12-19T12:10:48+08:00',
      overall_progress_pct: 100,
      overall_eta_iso: '2026-12-19T12:08:27+08:00',
      stages: [
        { id: 's2', name: 'Stage 2', status: 'done', progress_pct: 100, duration_hours: 9.41, eta_iso: '2026-12-18T21:38:00+08:00' },
        { id: 's3', name: 'Stage 3', status: 'done', progress_pct: 100, duration_hours: 14.49, eta_iso: '2026-12-19T12:08:27+08:00' },
        { id: 'eval', name: 'ONNX Export & Eval', status: 'pending', progress_pct: 0, start_iso: null, eta_iso: null, duration_hours: null, needs_human_after: true },
      ],
      human_intervention: { needed: false },
      auto_supervision: { has_timer_or_cron: true, description: '12:14 CST timer' },
    },
    '2026-12-19T12:10:48+08:00',
  );
  assert.equal(go2.status, 'queued', 'Completed with pending stage + timer must downgrade to queued');
  assert.ok(go2.overall_progress_pct < 100 && go2.overall_progress_pct > 0, `Expected <100% progress, got ${go2.overall_progress_pct}`);
  assert.equal(go2.overall_progress_pct, 66.67);
  assert.equal(go2.overall_eta_iso, null, 'Past overall_eta_iso from completed stage must be cleared when pending stage has null ETA');
  assert.equal(go2.human_intervention.needed, false);

  // Case B: g1:1.1 bug — completed with scheduled pending eval stage (all durations known -> weighted <= 99, ETA promoted)
  const g1 = normalizeReport(
    {
      task_name: 'g1-climb-high',
      status: 'completed',
      reported_at: '2026-12-19T01:31:42+08:00',
      overall_progress_pct: 100,
      overall_eta_iso: '2026-12-19T01:31:42+08:00',
      stages: [
        { id: 'train', name: 'Train', status: 'done', progress_pct: 100, duration_hours: 14, eta_iso: '2026-12-19T01:31:42+08:00' },
        { id: 'eval', name: 'Dual Eval', status: 'pending', progress_pct: 0, duration_hours: 0.13, start_iso: '2026-12-19T01:47:27+08:00', eta_iso: '2026-12-19T01:55:00+08:00' },
      ],
      auto_supervision: { has_timer_or_cron: true, description: '01:47:27 timer' },
    },
    '2026-12-19T01:31:42+08:00',
  );
  assert.equal(g1.status, 'queued');
  assert.equal(g1.overall_progress_pct, 99, 'Weighted progress with pending stage must clamp to <= 99');
  assert.equal(g1.overall_eta_iso, '2026-12-19T01:55:00+08:00', 'Must promote overall_eta_iso to pending stage ETA');

  // Case C: completed with pending stage, no timer/schedule, human_intervention.needed = true -> waiting_human
  const waitHuman = normalizeReport(
    {
      task_name: 'needs-confirm',
      status: 'completed',
      reported_at: '2026-12-19T12:15:00+08:00',
      overall_progress_pct: 100,
      overall_eta_iso: '2026-12-19T12:00:00+08:00',
      stages: [
        { id: 's1', name: 'Train', status: 'done', progress_pct: 100, eta_iso: '2026-12-19T12:00:00+08:00' },
        { id: 's2', name: 'Deploy', status: 'pending', progress_pct: 0, start_iso: null, eta_iso: null },
      ],
      human_intervention: { needed: true, urgency: 'now', reason: '确认后执行部署' },
      auto_supervision: { has_timer_or_cron: false },
    },
    '2026-12-19T12:15:00+08:00',
  );
  assert.equal(waitHuman.status, 'waiting_human');
  assert.equal(waitHuman.overall_progress_pct, 50);
  assert.equal(waitHuman.overall_eta_iso, null);
  assert.equal(waitHuman.human_intervention.needed, true);

  // Case D: completed with running / failed / blocked stages
  const hasRunning = normalizeReport(
    {
      task_name: 'still-running',
      status: 'completed',
      overall_progress_pct: 100,
      stages: [
        { id: 's1', status: 'done', progress_pct: 100 },
        { id: 's2', status: 'running', progress_pct: 40 },
      ],
    },
    '2026-12-19T12:15:00+08:00',
  );
  assert.equal(hasRunning.status, 'running');
  assert.equal(hasRunning.overall_progress_pct, 70);

  const hasFailed = normalizeReport(
    {
      task_name: 'has-failed',
      status: 'completed',
      overall_progress_pct: 100,
      stages: [
        { id: 's1', status: 'done', progress_pct: 100 },
        { id: 's2', status: 'failed', progress_pct: 20 },
      ],
    },
    '2026-12-19T12:15:00+08:00',
  );
  assert.equal(hasFailed.status, 'failed');
  assert.equal(hasFailed.overall_progress_pct, 60);

  const hasBlocked = normalizeReport(
    {
      task_name: 'has-blocked',
      status: 'completed',
      overall_progress_pct: 100,
      stages: [
        { id: 's1', status: 'done', progress_pct: 100 },
        { id: 's2', status: 'blocked', progress_pct: 0 },
      ],
    },
    '2026-12-19T12:15:00+08:00',
  );
  assert.equal(hasBlocked.status, 'waiting_human');
  assert.equal(hasBlocked.human_intervention.needed, true);
  assert.equal(hasBlocked.overall_progress_pct, 50);

  // Case E: genuinely all-done completed stays completed at 100% with historical ETA intact
  const allDone = normalizeReport(
    {
      task_name: 'truly-done',
      status: 'completed',
      reported_at: '2026-12-19T13:40:00+08:00',
      overall_progress_pct: 100,
      overall_eta_iso: '2026-12-19T13:33:00+08:00',
      stages: [
        { id: 's1', status: 'done', progress_pct: 100, eta_iso: '2026-12-19T12:08:27+08:00' },
        { id: 's2', status: 'done', progress_pct: 100, eta_iso: '2026-12-19T13:33:00+08:00' },
        { id: 's3', status: 'skipped', progress_pct: 0, eta_iso: null },
      ],
    },
    '2026-12-19T13:40:00+08:00',
  );
  assert.equal(allDone.status, 'completed');
  assert.equal(allDone.overall_progress_pct, 100);
  assert.equal(allDone.overall_eta_iso, '2026-12-19T13:33:00+08:00');
});

test('isReportAllCompleted and computeAlertBuckets guard legacy pending stages and stale handled records with eta_iso:null', () => {
  // 1. Direct isReportAllCompleted checks (including legacy state.json status==='completed' with pending stage)
  assert.equal(
    isReportAllCompleted({
      status: 'completed',
      stages: [
        { id: 's1', status: 'done' },
        { id: 's2', status: 'pending' },
      ],
    }),
    false,
    'Legacy status=completed with a pending stage must NOT be considered all-completed',
  );
  assert.equal(
    isReportAllCompleted({
      status: 'completed',
      stages: [{ id: 's1', status: 'done' }, { id: 's2', status: 'blocked' }],
    }),
    false,
  );
  assert.equal(
    isReportAllCompleted({
      status: 'completed',
      stages: [{ id: 's1', status: 'done' }, { id: 's2', status: 'skipped' }],
    }),
    true,
  );
  assert.equal(isReportAllCompleted({ status: 'completed', stages: [] }), true);

  // 2. computeAlertBuckets: legacy completed+pending emits no completed alert; old handled record cannot silence new eta_iso:null intervention
  const nowIso = '2026-12-19T13:45:00+08:00';
  const nowMs = Date.parse(nowIso);
  const legacyPendingKey = 'gpu-node-a::g1:1.1';
  const staleHandledKey = 'gpu-node-a::go2:1.4';
  const freshHandledKey = 'gpu-node-a::go2:1.5';

  const config = {
    alertLeadMinutes: 60,
    servers: [{ host: 'gpu-node-a', label: 'gpu-node-a', enabled: true }],
    pinnedPanes: [
      { paneKey: legacyPendingKey, host: 'gpu-node-a', target: 'g1:1.1', label: 'g1-legacy' },
      { paneKey: staleHandledKey, host: 'gpu-node-a', target: 'go2:1.4', label: 'go2-new-hi' },
      { paneKey: freshHandledKey, host: 'gpu-node-a', target: 'go2:1.5', label: 'go2-fresh-ack' },
    ],
  };

  const telemetry = {
    'gpu-node-a': { host: 'gpu-node-a', reachable: true, collectedAt: nowIso, gpus: [], panes: [] },
  };

  const reports = {
    // Legacy state.json entry where status==='completed' but eval stage is still pending
    [legacyPendingKey]: {
      finishedAt: '2026-12-19T01:32:00+08:00',
      parsed: {
        task_name: 'g1-climb-high',
        status: 'completed',
        reported_at: '2026-12-19T01:31:42+08:00',
        overall_eta_iso: '2026-12-19T01:55:00+08:00',
        stages: [
          { id: 'train', name: 'Train', status: 'done', progress_pct: 100, eta_iso: '2026-12-19T01:31:42+08:00' },
          { id: 'eval', name: 'Eval', status: 'pending', progress_pct: 0, start_iso: '2026-12-19T01:47:27+08:00', eta_iso: '2026-12-19T01:55:00+08:00' },
        ],
        human_intervention: { needed: false, urgency: 'none', eta_iso: null },
      },
    },
    // New 12-19 waiting_human intervention with eta_iso: null, while interventionStates still has ancient 12-17 handled record
    [staleHandledKey]: {
      finishedAt: '2026-12-19T13:40:15+08:00',
      parsed: normalizeReport(
        {
          task_name: 'go2-post12-review',
          status: 'waiting_human',
          reported_at: '2026-12-19T13:40:00+08:00',
          stages: [
            { id: 's3', name: 'Stage 3', status: 'done', progress_pct: 100, eta_iso: '2026-12-19T12:08:27+08:00' },
            { id: 'eval', name: 'ONNX Eval', status: 'blocked', progress_pct: 100, eta_iso: null },
          ],
          human_intervention: {
            needed: true,
            urgency: 'now',
            eta_iso: null,
            reason: '全量评测已完成，请确认是否部署真机',
          },
        },
        '2026-12-19T13:40:00+08:00',
      ),
    },
    // Same kind of eta_iso: null intervention, but genuinely acked AFTER reported_at
    [freshHandledKey]: {
      finishedAt: '2026-12-19T13:40:15+08:00',
      parsed: normalizeReport(
        {
          task_name: 'go2-fresh-acked',
          status: 'waiting_human',
          reported_at: '2026-12-19T13:40:00+08:00',
          stages: [{ id: 's1', name: 'Review', status: 'blocked', progress_pct: 0, eta_iso: null }],
          human_intervention: {
            needed: true,
            urgency: 'now',
            eta_iso: null,
            reason: '已由人工确认处理',
          },
        },
        '2026-12-19T13:40:00+08:00',
      ),
    },
  };

  const interventionStates = {
    // Ancient 2-day-old handled record from 2026-12-17!
    [staleHandledKey]: {
      status: 'handled',
      updatedAt: '2026-12-17T16:09:24+08:00',
      forEtaIso: '2026-12-17T08:03:32+08:00',
      note: 'old run',
    },
    // Freshly handled AFTER 13:40:00 report!
    [freshHandledKey]: {
      status: 'handled',
      updatedAt: '2026-12-19T13:43:00+08:00',
      forEtaIso: '2026-12-19T13:40:00+08:00',
      note: 'checked',
    },
  };

  const { alerts, handledAlerts } = computeAlertBuckets({
    config,
    telemetry,
    reports,
    interventionStates,
    nowMs,
  });

  // Legacy completed-with-pending-stage must NOT emit a 'completed' alert
  assert.ok(
    !alerts.some((a) => a.paneKey === legacyPendingKey && a.type === 'completed'),
    'Legacy status=completed with pending stage must NOT emit completed alert',
  );

  // Ancient 12-17 handled record must NOT silence the new 12-19 intervention (eta_iso: null)
  assert.ok(
    alerts.some((a) => a.paneKey === staleHandledKey && a.type === 'intervention'),
    'Ancient handled record must NOT silence newer intervention whose eta_iso is null',
  );
  assert.ok(
    !handledAlerts.some((a) => a.paneKey === staleHandledKey),
    'Stale handled record must NOT place newer intervention into handledAlerts',
  );

  // Freshly handled (updatedAt >= reported_at) MUST move intervention into handledAlerts
  assert.ok(
    !alerts.some((a) => a.paneKey === freshHandledKey && a.type === 'intervention'),
    'Freshly handled intervention (updatedAt >= reported_at) must clear active alert',
  );
  assert.ok(
    handledAlerts.some((a) => a.paneKey === freshHandledKey && a.type === 'intervention'),
    'Freshly handled intervention must appear in handledAlerts',
  );
});

test('checkEventDrivenQueries auto-refreshes queued and legacy pending-stage tasks (schedule, timer_followup, gpu_active) without spamming completed or static waiting_human tasks', async () => {
  const dir = makeTempDir();
  const sshCfg = path.join(dir, 'ssh_config');
  fs.writeFileSync(sshCfg, 'Host gpu-node-a\n', 'utf8');

  let currentNowMs = Date.parse('2026-12-19T12:12:00+08:00');
  const gpuState = {
    3: { utilPct: 0, memUsedMiB: 20 },
    4: { utilPct: 0, memUsedMiB: 20 },
    5: { utilPct: 0, memUsedMiB: 20 },
    6: { utilPct: 0, memUsedMiB: 20 },
    7: { utilPct: 0, memUsedMiB: 20 },
  };
  const roCalls = [];

  const queuedSchedKey = 'gpu-node-a::g1:1.1';
  const legacyTimerKey = 'gpu-node-a::go2:1.4';
  const gpuWakeKey = 'gpu-node-a::go2:1.5';
  const trulyDoneKey = 'gpu-node-a::g1:1.2';
  const staticWaitKey = 'gpu-node-a::g1:1.4';

  const app = createAppServer({
    dataDir: dir,
    sshConfigPath: sshCfg,
    startBackgroundLoops: false,
    nowFn: () => new Date(currentNowMs),
    overdueRecheckMs: 15 * 60_000,
    overdueCooldownMs: 15 * 60_000,
    gpuActiveRecheckMs: 2 * 60_000,
    gpuActiveCooldownMs: 5 * 60_000,
    collectors: {
      ensureSshControlDir: () => {},
      collectHostTelemetry: async (host) => ({
        host,
        reachable: true,
        error: null,
        collectedAt: formatLocalIso(new Date(currentNowMs)),
        latencyMs: 12,
        disks: [],
        gpus: Object.entries(gpuState).map(([idx, st]) => ({
          index: Number(idx),
          name: 'RTX 4090',
          utilPct: st.utilPct,
          memUsedMiB: st.memUsedMiB,
          memTotalMiB: 24564,
          processes: st.utilPct >= 10 ? [{ pid: 9999, user: 'researcher', memMiB: st.memUsedMiB, cmd: 'python eval.py' }] : [],
        })),
        panes: [],
      }),
    },
    queriers: {
      queryPaneLive: async () => {
        throw new Error('Event-driven auto refresh must NEVER call live injection');
      },
      queryPaneReadOnly: async ({ host, target }) => {
        const pk = `${host}::${target}`;
        roCalls.push({ paneKey: pk, at: currentNowMs });
        const prev = app.store.getReports()[pk];
        return {
          ok: true,
          mode: 'readonly',
          rawText: '{}',
          parsed: prev.parsed,
          meta: { engine: 'shadow-fork', sources: ['pane'] },
          error: null,
          startedAt: formatLocalIso(new Date(currentNowMs)),
          finishedAt: formatLocalIso(new Date(currentNowMs)),
        };
      },
    },
  });

  // Replace seeded panes with our 5 test panes on gpu-node-a
  for (const p of app.store.getConfig().pinnedPanes.map((x) => x.paneKey)) {
    app.store.unpinPane(p);
  }
  app.store.pinPane({ host: 'gpu-node-a', target: 'g1:1.1', label: 'queued-sched' });
  app.store.pinPane({ host: 'gpu-node-a', target: 'go2:1.4', label: 'legacy-timer' });
  app.store.pinPane({ host: 'gpu-node-a', target: 'go2:1.5', label: 'gpu-wake' });
  app.store.pinPane({ host: 'gpu-node-a', target: 'g1:1.2', label: 'truly-done' });
  app.store.pinPane({ host: 'gpu-node-a', target: 'g1:1.4', label: 'static-wait' });

  // 1. Queued task with pending stage start_iso=12:14 & eta_iso=12:25
  app.store.setReport(queuedSchedKey, {
    ok: true,
    mode: 'readonly',
    finishedAt: '2026-12-19T12:10:00+08:00',
    parsed: {
      task_name: 'Queued Scheduled Eval',
      status: 'queued',
      reported_at: '2026-12-19T12:10:00+08:00',
      gpu_indices: [6],
      overall_eta_iso: '2026-12-19T12:25:00+08:00',
      stages: [
        { id: 's1', name: 'Train', status: 'done', progress_pct: 100, eta_iso: '2026-12-19T12:08:00+08:00' },
        { id: 's2', name: 'Eval', status: 'pending', progress_pct: 0, start_iso: '2026-12-19T12:14:00+08:00', eta_iso: '2026-12-19T12:25:00+08:00' },
      ],
      auto_supervision: { has_timer_or_cron: true, description: '12:14 timer' },
      human_intervention: { needed: false, urgency: 'none', eta_iso: null },
    },
  });

  // 2. Legacy state.json status==='completed' with trailing pending stage (null start/eta) + active timer
  app.store.setReport(legacyTimerKey, {
    ok: true,
    mode: 'readonly',
    finishedAt: '2026-12-19T12:10:00+08:00',
    parsed: {
      task_name: 'Legacy Completed With Pending Eval',
      status: 'completed',
      reported_at: '2026-12-19T12:10:00+08:00',
      gpu_indices: [7],
      overall_eta_iso: '2026-12-19T12:08:27+08:00',
      stages: [
        { id: 's2', name: 'Stage 2', status: 'done', progress_pct: 100, eta_iso: '2026-12-18T21:38:00+08:00' },
        { id: 's3', name: 'Stage 3', status: 'done', progress_pct: 100, eta_iso: '2026-12-19T12:08:27+08:00' },
        { id: 'eval', name: 'ONNX Eval', status: 'pending', progress_pct: 0, start_iso: null, eta_iso: null },
      ],
      auto_supervision: { has_timer_or_cron: true, description: '12:14 CST timer' },
      human_intervention: { needed: false, urgency: 'none', eta_iso: null },
    },
  });

  // 3. waiting_human with pending stage (no timer/schedule) — stays quiet while GPU 5 idle, wakes when GPU 5 becomes active
  app.store.setReport(gpuWakeKey, {
    ok: true,
    mode: 'readonly',
    finishedAt: '2026-12-19T12:10:00+08:00',
    parsed: {
      task_name: 'Waiting Human GPU Wake',
      status: 'waiting_human',
      reported_at: '2026-12-19T12:10:00+08:00',
      gpu_indices: [5],
      overall_eta_iso: null,
      stages: [
        { id: 's1', name: 'Train', status: 'done', progress_pct: 100 },
        { id: 's2', name: 'Eval', status: 'pending', progress_pct: 0, start_iso: null, eta_iso: null },
      ],
      auto_supervision: { has_timer_or_cron: false, description: '' },
      human_intervention: { needed: true, urgency: 'now', eta_iso: null },
    },
  });

  // 4. Truly all-completed task (even with leftover has_timer_or_cron: true) -> must NEVER trigger!
  app.store.setReport(trulyDoneKey, {
    ok: true,
    mode: 'readonly',
    finishedAt: '2026-12-19T12:00:00+08:00',
    parsed: {
      task_name: 'Truly All Done',
      status: 'completed',
      reported_at: '2026-12-19T12:00:00+08:00',
      gpu_indices: [4],
      overall_eta_iso: '2026-12-19T11:55:00+08:00',
      stages: [
        { id: 's1', name: 'Train', status: 'done', progress_pct: 100 },
        { id: 's2', name: 'Eval', status: 'done', progress_pct: 100 },
      ],
      auto_supervision: { has_timer_or_cron: true, description: 'stale' },
      human_intervention: { needed: false, urgency: 'none', eta_iso: null },
    },
  });

  // 5. Static waiting_human with no timer, no pending ETA, idle GPU -> must NEVER trigger!
  app.store.setReport(staticWaitKey, {
    ok: true,
    mode: 'readonly',
    finishedAt: '2026-12-19T12:00:00+08:00',
    parsed: {
      task_name: 'Static Waiting Human',
      status: 'waiting_human',
      reported_at: '2026-12-19T12:00:00+08:00',
      gpu_indices: [3],
      overall_eta_iso: null,
      stages: [
        { id: 's1', name: 'Train', status: 'done', progress_pct: 100 },
        { id: 's2', name: 'Manual Eval', status: 'pending', progress_pct: 0, start_iso: null, eta_iso: null },
      ],
      auto_supervision: { has_timer_or_cron: false, description: '' },
      human_intervention: { needed: true, urgency: 'now', eta_iso: null },
    },
  });

  try {
    // 1. At 12:12:00 (all GPUs idle, before 12:14 start_iso, <15m recheck) -> NONE trigger
    await app.refreshHostTelemetry('gpu-node-a');
    const r0 = await app.checkEventDrivenQueries();
    assert.deepEqual(r0.triggered, [], 'Nothing should trigger at 12:12 before schedule/recheck');

    // 2. At 12:15:30 (> 12:14:00 + 60s) -> queuedSchedKey triggers one-shot eta_reached on pending start_iso
    currentNowMs = Date.parse('2026-12-19T12:15:30+08:00');
    const r1 = await app.checkEventDrivenQueries();
    assert.equal(r1.triggered.length, 1);
    assert.equal(r1.triggered[0].paneKey, queuedSchedKey);
    assert.equal(r1.triggered[0].trigger, 'eta_reached');
    assert.equal(r1.triggered[0].etaIso, '2026-12-19T12:14:00+08:00');

    // 3. At 12:16:30 -> same start_iso must NOT re-trigger
    currentNowMs = Date.parse('2026-12-19T12:16:30+08:00');
    const r2 = await app.checkEventDrivenQueries();
    assert.deepEqual(r2.triggered, [], 'Pending start_iso eta_reached must be one-shot');

    // 4. At 12:26:30 (> 12:25:00 + 60s for queuedSchedKey; 16.5m >= 15m for legacyTimerKey) -> both fire!
    currentNowMs = Date.parse('2026-12-19T12:26:30+08:00');
    const r3 = await app.checkEventDrivenQueries();
    const trigMap3 = Object.fromEntries(r3.triggered.map((t) => [t.paneKey, t.trigger]));
    assert.equal(trigMap3[queuedSchedKey], 'eta_reached', 'Pending stage eta_iso must trigger eta_reached');
    assert.equal(trigMap3[legacyTimerKey], 'timer_followup', 'Legacy completed+pending+timer must trigger timer_followup');
    assert.equal(r3.triggered.length, 2, 'Truly completed and static waiting_human must NOT trigger');

    // 5. At 12:32:00 (within 15m cooldown) -> NONE trigger
    currentNowMs = Date.parse('2026-12-19T12:32:00+08:00');
    const r4 = await app.checkEventDrivenQueries();
    assert.deepEqual(r4.triggered, [], 'Must respect overdueCooldownMs (15m)');

    // 6. At 12:43:00 (>= 15m since 12:26:30) -> queuedSchedKey triggers eta_overdue, legacyTimerKey triggers timer_followup
    currentNowMs = Date.parse('2026-12-19T12:43:00+08:00');
    const r5 = await app.checkEventDrivenQueries();
    const trigMap5 = Object.fromEntries(r5.triggered.map((t) => [t.paneKey, t.trigger]));
    assert.equal(trigMap5[queuedSchedKey], 'eta_overdue', 'Overdue pending stage must periodically re-check via eta_overdue');
    assert.equal(trigMap5[legacyTimerKey], 'timer_followup', 'Unscheduled timer pending task must calmly re-check after cooldown');
    assert.equal(r5.triggered.length, 2);

    // 7. Bound GPU becomes active on gpuWakeKey (GPU 5) and on trulyDoneKey (GPU 4) -> ONLY gpuWakeKey triggers gpu_active!
    currentNowMs = Date.parse('2026-12-19T12:44:00+08:00');
    gpuState[5] = { utilPct: 55, memUsedMiB: 4800 };
    gpuState[4] = { utilPct: 80, memUsedMiB: 12000 }; // another user reusing trulyDoneKey's old GPU must NOT spam trulyDoneKey
    await app.refreshHostTelemetry('gpu-node-a');
    const r6 = await app.checkEventDrivenQueries();
    assert.equal(r6.triggered.length, 1);
    assert.equal(r6.triggered[0].paneKey, gpuWakeKey);
    assert.equal(r6.triggered[0].trigger, 'gpu_active');

    // 8. 1 minute later (within 5m gpuActiveCooldownMs) -> gpuWakeKey must NOT re-trigger
    currentNowMs = Date.parse('2026-12-19T12:45:00+08:00');
    await app.refreshHostTelemetry('gpu-node-a');
    const r7 = await app.checkEventDrivenQueries();
    assert.deepEqual(r7.triggered, [], 'Must respect gpuActiveCooldownMs (5m)');

    // Verify trulyDoneKey & staticWaitKey were NEVER queried across the entire timeline
    assert.ok(!roCalls.some((c) => c.paneKey === trulyDoneKey), 'Truly all-completed pane must NEVER auto-trigger');
    assert.ok(!roCalls.some((c) => c.paneKey === staticWaitKey), 'Static waiting_human pane must NEVER auto-trigger');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
