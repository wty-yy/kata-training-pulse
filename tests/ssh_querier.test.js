import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SENTINEL_START,
  SENTINEL_END,
} from '../src/schema.js';
import {
  ensureSshControlDir,
  buildSshControlPath,
  classifyPaneAgent,
  splitAgyScreenRegions,
  analyzePaneOutput,
  parseNvidiaSmiXml,
  parseNvidiaSmiOutput,
  parseDfOutput,
  normalizeTelemetryPayload,
} from '../src/ssh_collector.js';
import {
  collapsePromptSingleLine,
  makeRequestTag,
  buildTaggedSingleLinePrompt,
  extractAfterReqTag,
  extractLatestTranscriptReply,
  checkRemoteDiskSafety,
  parseSwarmPlan,
  parseSwarmBoard,
  selectRelevantSiblingPanes,
  buildShadowForkMeta,
  formatShadowForkPrompt,
  heuristicExtractReport,
  queryPaneLive,
  queryPaneReadOnly,
} from '../src/ai_querier.js';
import {
  parseStreamJsonLine,
  parseConversationsListOutput,
  diffWorkspaceSnapshots,
} from '../src/site_assistant.js';
import {
  computeWsAcceptKey,
  encodeWsFrame,
  decodeWsFrames,
  findPidsHoldingConversationLock,
  waitForProcessAndLockRelease,
} from '../src/site_terminal.js';

function makeTempDir(prefix = 'trainmon-ssh-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ============================================================================
// 1. ssh_collector.js unit tests
// ============================================================================

test('ensureSshControlDir creates directory with strict 0700 mode', () => {
  const dir = makeTempDir();
  try {
    const ctl = ensureSshControlDir(path.join(dir, 'ctl'));
    const stat = fs.statSync(ctl);
    assert.equal(stat.mode & 0o777, 0o700);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildSshControlPath stays safely under Linux 108-byte sun_path limit even for deep paths', () => {
  const dir = makeTempDir();
  try {
    const normalPath = buildSshControlPath(dir, 'gpu-node-a');
    assert.ok(Buffer.byteLength(normalPath, 'utf8') <= 86);
    assert.ok(normalPath.startsWith(dir));

    const deepDir = path.join(dir, 'a'.repeat(40), 'b'.repeat(40), 'ssh_ctl');
    const fallbackPath = buildSshControlPath(deepDir, 'very-long-hostname-example');
    assert.ok(Buffer.byteLength(fallbackPath, 'utf8') <= 86);
    assert.ok(fallbackPath.startsWith(os.tmpdir()));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseNvidiaSmiOutput parses GPUs, processes, and N/A fields accurately', () => {
  const gpuCsv = [
    '1, GPU-uuid-1, NVIDIA GeForce RTX 4090, 97, 18432, 24564, 71, 385.20, 450.00',
    '0, GPU-uuid-0, NVIDIA GeForce RTX 4090, 0, 120, 24564, 34, [N/A], [Not Supported]',
  ].join('\n');
  const appsCsv = [
    'GPU-uuid-1, 12345, 18200',
    'GPU-uuid-1, 67890, 200',
  ].join('\n');
  const psLines = [
    '  12345 researcher       1-04:12:33 python train.py --task Go2-PPO --gpu 1',
    '  67890 alice       00:15:02 python eval.py',
  ].join('\n');

  const gpus = parseNvidiaSmiOutput(gpuCsv, appsCsv, psLines);
  assert.equal(gpus.length, 2);
  // Sorted by index
  assert.equal(gpus[0].index, 0);
  assert.equal(gpus[0].utilPct, 0);
  assert.equal(gpus[0].memUsedMiB, 120);
  assert.equal(gpus[0].powerW, null);
  assert.equal(gpus[0].powerLimitW, null);
  assert.equal(gpus[0].processes.length, 0);

  assert.equal(gpus[1].index, 1);
  assert.equal(gpus[1].utilPct, 97);
  assert.equal(gpus[1].memUsedMiB, 18432);
  assert.equal(gpus[1].tempC, 71);
  assert.equal(gpus[1].powerW, 385.2);
  assert.equal(gpus[1].processes.length, 2);
  assert.equal(gpus[1].processes[0].pid, 12345);
  assert.equal(gpus[1].processes[0].type, 'C');
  assert.equal(gpus[1].processes[0].user, 'researcher');
  assert.equal(gpus[1].processes[0].etime, '1-04:12:33');
  assert.ok(gpus[1].processes[0].cmd.includes('Go2-PPO'));
});

test('parseNvidiaSmiXml and pmon fallback capture C, G, C+G processes, sort by memMiB desc, and preserve long cmds up to 2000 chars (#174)', () => {
  const longFlag = 'env.domains=[{"name":"mixed_stairs","difficulty":0.85,"params":"' + 'x'.repeat(820) + '"}]';
  const longCmd = `python3 scripts/train_rl.py --task G1-SMP ${longFlag} --seed 42`;
  assert.ok(longCmd.length > 850 && longCmd.length < 2000);
  const superLongCmd = `python3 scripts/huge.py --blob=${'z'.repeat(2400)}`;

  const xml = `
    <nvidia_smi_log>
      <gpu id="00000000:01:00.0">
        <minor_number>0</minor_number>
        <product_name>NVIDIA GeForce RTX 4090</product_name>
        <uuid>GPU-xml-0</uuid>
        <utilization><gpu_util>92 %</gpu_util></utilization>
        <fb_memory_usage><used>22100 MiB</used><total>24564 MiB</total></fb_memory_usage>
        <temperature><gpu_temp>66 C</gpu_temp></temperature>
        <gpu_power_readings><power_draw>340.5 W</power_draw><current_power_limit>450.0 W</current_power_limit></gpu_power_readings>
        <processes>
          <process_info>
            <pid>1001</pid>
            <type>G</type>
            <process_name>/usr/lib/xorg/Xorg</process_name>
            <used_memory>4 MiB</used_memory>
          </process_info>
          <process_info>
            <pid>2002</pid>
            <type>C+G</type>
            <process_name>/opt/isaac-sim/kit/python/bin/python3</process_name>
            <used_memory>6400 MiB</used_memory>
          </process_info>
          <process_info>
            <pid>3003</pid>
            <type>C</type>
            <process_name>python3</process_name>
            <used_memory>15500 MiB</used_memory>
          </process_info>
          <process_info>
            <pid>4004</pid>
            <type>C</type>
            <process_name>/container/hidden/worker</process_name>
            <used_memory>180 MiB</used_memory>
          </process_info>
        </processes>
      </gpu>
    </nvidia_smi_log>
  `;
  // Note: PID 4004 intentionally omitted from psLines to verify process_name fallback!
  const psLines = [
    `  1001 root      12-03:11:00 /usr/lib/xorg/Xorg :0`,
    `  2002 researcher   02:15:40 ${superLongCmd}`,
    `  3003 researcher   05:30:12 ${longCmd}`,
  ].join('\n');

  const gpus = parseNvidiaSmiXml(xml, psLines);
  assert.equal(gpus.length, 1);
  const procs = gpus[0].processes;
  assert.equal(procs.length, 4, 'Must keep all C, G, C+G and ps-omitted processes');
  // Sorted descending by memMiB: 3003 (15500) -> 2002 (6400) -> 4004 (180) -> 1001 (4)
  assert.deepEqual(
    procs.map((p) => ({ pid: p.pid, type: p.type, memMiB: p.memMiB })),
    [
      { pid: 3003, type: 'C', memMiB: 15500 },
      { pid: 2002, type: 'C+G', memMiB: 6400 },
      { pid: 4004, type: 'C', memMiB: 180 },
      { pid: 1001, type: 'G', memMiB: 4 },
    ],
  );
  // Long command >260 chars preserved intact!
  assert.equal(procs[0].cmd, longCmd);
  assert.ok(procs[0].cmd.endsWith('--seed 42'));
  // Super-long command safely capped at 2000 chars
  assert.equal(procs[1].cmd.length, 2000);
  // Process omitted from ps keeps nvidia-smi <process_name> fallback
  assert.equal(procs[2].cmd, '/container/hidden/worker');

  // Also test parseNvidiaSmiOutput with pmon fallback adding G/C+G processes & preserving long cmd
  const gpuCsv = '0, GPU-csv-0, NVIDIA GeForce RTX 4090, 88, 16000, 24564, 62, 310.0, 450.0';
  const appsCsv = 'GPU-csv-0, 3003, 15500';
  const pmonLines = [
    '# gpu        pid  type    sm    mem    enc    dec    jpg    ofa     fb   ccpm   command',
    '    0       3003     C    85     40      -      -      -      -  15500      0   python3',
    '    0       1001     G     0      0      -      -      -      -      4      0   Xorg',
    '    0       2002   C+G    12     10      -      -      -      -   6400      0   isaac',
  ].join('\n');
  const csvGpus = parseNvidiaSmiOutput(gpuCsv, appsCsv, psLines, pmonLines);
  assert.equal(csvGpus[0].processes.length, 3);
  assert.deepEqual(
    csvGpus[0].processes.map((p) => [p.pid, p.type]),
    [[3003, 'C'], [2002, 'C+G'], [1001, 'G']],
  );
  assert.equal(csvGpus[0].processes[0].cmd, longCmd);
});

test('classifyPaneAgent distinguishes agy, agy2, codex, opencode, claude, gemini, and shell', () => {
  assert.deepEqual(
    classifyPaneAgent({ currentCommand: 'agy', title: 'agy' }),
    { isAi: true, agentType: 'agy' },
  );
  assert.deepEqual(
    classifyPaneAgent({ currentCommand: 'agy2', title: 'agy2 --resume abc' }),
    { isAi: true, agentType: 'agy' },
  );
  assert.deepEqual(
    classifyPaneAgent({ currentCommand: 'codex', title: '' }),
    { isAi: true, agentType: 'codex' },
  );
  assert.deepEqual(
    classifyPaneAgent({ currentCommand: 'bash', title: 'OC | G1 Training' }),
    { isAi: true, agentType: 'opencode' },
  );
  assert.deepEqual(
    classifyPaneAgent({ currentCommand: 'claude', title: '' }),
    { isAi: true, agentType: 'claude' },
  );
  assert.deepEqual(
    classifyPaneAgent({
      currentCommand: 'node',
      title: '✦ Gemini CLI',
      childCommands: ['node /usr/local/bin/gemini'],
    }),
    { isAi: true, agentType: 'gemini' },
  );
  assert.deepEqual(
    classifyPaneAgent({
      currentCommand: 'python3',
      title: 'train.py',
      childCommands: ['python3 train.py --headless'],
    }),
    { isAi: false, agentType: 'shell' },
  );
});

test('analyzePaneOutput detects agy vim mode (insert vs normal vs non-vim)', () => {
  const makeAgyScreen = (statusLine) => [
    '○ Thought for 12.4s',
    'Training is progressing smoothly.',
    '────────────────────────────────────────',
    '> ',
    '────────────────────────────────────────',
    statusLine,
  ].join('\n');

  const ins = analyzePaneOutput(makeAgyScreen('-- INSERT -- ? for shortcuts   gemini-3.1-pro'), {
    agentType: 'agy',
    editorMode: 'vim',
  });
  assert.equal(ins.vimMode, 'insert');
  assert.equal(ins.agentBusy, false);

  const normExplicit = analyzePaneOutput(makeAgyScreen('-- NORMAL -- ? for shortcuts'), {
    agentType: 'agy',
    editorMode: 'vim',
  });
  assert.equal(normExplicit.vimMode, 'normal');

  // Real agy behavior: in vim normal mode it hides '-- INSERT --' and shows bare '? for shortcuts'
  const normImplicit = analyzePaneOutput(makeAgyScreen('? for shortcuts   gemini-3.1-pro'), {
    agentType: 'agy',
    editorMode: 'vim',
  });
  assert.equal(normImplicit.vimMode, 'normal');

  // Non-vim user showing '? for shortcuts' stays 'unknown'
  const nonVim = analyzePaneOutput(makeAgyScreen('? for shortcuts   gemini-3.1-pro'), {
    agentType: 'agy',
    editorMode: null,
  });
  assert.equal(nonVim.vimMode, 'unknown');
});

test('analyzePaneOutput does NOT falsely mark idle agy pane busy when background Swarm/cron lines appear below prompt box', () => {
  const screenWithSwarmAndCron = [
    '○ Thought for 58.4s',
    '● Used 13 tools',
    'Stage 1 running normally at iter 320/5000.',
    '────────────────────────────────────────────────────',
    '> ',
    '────────────────────────────────────────────────────',
    '● Swarm(motion-rl-sim): 2 working · alt+s board · alt+x dismiss',
    '● Agent(worker:eval-watcher) running...',
    '● cron (every hour) · next run in 34m',
    '────────────────────────────────────────────────────',
    '-- INSERT -- ? for shortcuts',
  ].join('\n');

  const regions = splitAgyScreenRegions(screenWithSwarmAndCron);
  assert.equal(regions.hasPromptBox, true);
  assert.equal(regions.belowInputLines.length, 3);

  const res = analyzePaneOutput(screenWithSwarmAndCron, {
    agentType: 'agy',
    editorMode: 'vim',
  });
  assert.equal(res.agentBusy, false, 'Background Swarm/Agent lines below prompt box must not mark main turn busy');
  assert.equal(res.vimMode, 'insert');
  assert.equal(res.badges.length, 3);
  assert.ok(res.badges.some((b) => b.includes('Swarm(motion-rl-sim)')));
  assert.ok(res.badges.some((b) => b.includes('cron (every hour)')));
  assert.ok(!res.badges.some((b) => b.includes('alt+s board')), 'shortcut hints should be trimmed from badges');
});

test('analyzePaneOutput detects genuinely busy agy and codex panes', () => {
  const busySpinner = [
    '⠋ Thinking...',
    '────────────────────────────────────────',
    '> ',
    '────────────────────────────────────────',
    '-- INSERT -- ? for shortcuts',
  ].join('\n');
  assert.equal(
    analyzePaneOutput(busySpinner, { agentType: 'agy', editorMode: 'vim' }).agentBusy,
    true,
  );

  const busyEsc = [
    'Running check...',
    '────────────────────────────────────────',
    '> ',
    '────────────────────────────────────────',
    'esc to interrupt · gemini-3.1-pro',
  ].join('\n');
  assert.equal(
    analyzePaneOutput(busyEsc, { agentType: 'agy', editorMode: 'vim' }).agentBusy,
    true,
  );

  // Slash command popup has 'esc to cancel' and '↑/↓ Navigate', should NOT be treated as busy
  const slashPopup = [
    'Done.',
    '────────────────────────────────────────',
    '> /',
    '────────────────────────────────────────',
    '↑/↓ Navigate · Enter Select · esc to cancel',
    '────────────────────────────────────────',
    '-- INSERT -- ? for shortcuts',
  ].join('\n');
  assert.equal(
    analyzePaneOutput(slashPopup, { agentType: 'agy', editorMode: 'vim' }).agentBusy,
    false,
  );

  // Busy vs idle codex
  assert.equal(
    analyzePaneOutput('⠙ Working on logs...\nesc to interrupt', { agentType: 'codex' }).agentBusy,
    true,
  );
  assert.equal(
    analyzePaneOutput('Done checking logs.\n› Ask Codex to do anything', { agentType: 'codex' }).agentBusy,
    false,
  );
});

test('normalizeTelemetryPayload preserves spaces/colons in session names and resolves fields', () => {
  const payload = {
    gpuCsv: '0, GPU-0, NVIDIA GeForce RTX 4090, 88, 12000, 24564, 65, 310.5, 450.0',
    appsCsv: 'GPU-0, 999, 11800',
    psLines: '999 researcher 02:11:00 python train.py',
    panes: [
      {
        tmuxPaneId: '%14',
        session: 'go2 rl lab3 ea',
        windowIndex: 2,
        paneIndex: 1,
        panePid: 4321,
        currentCommand: 'agy',
        title: 'agy',
        cwd: '/data/researcher/go2',
        childCommands: ['/home/researcher/.local/bin/agy'],
        conversationId: '75dd1da9-6553-4f9a-a859-7891c291aed3',
        appDataDir: '/home/researcher/.gemini/antigravity-cli',
        editorMode: 'vim',
        capture: [
          'Ready.',
          '────────────────────────────────────',
          '> ',
          '────────────────────────────────────',
          '● 40m timer',
          '────────────────────────────────────',
          '? for shortcuts',
        ].join('\n'),
      },
    ],
  };

  const tel = normalizeTelemetryPayload('gpu-node-a', payload, {
    collectedAt: '2026-12-16T18:00:00Z',
    latencyMs: 142,
  });

  assert.equal(tel.reachable, true);
  assert.equal(tel.gpus.length, 1);
  assert.equal(tel.panes.length, 1);
  const pane = tel.panes[0];
  assert.equal(pane.paneKey, 'gpu-node-a::go2 rl lab3 ea:2.1');
  assert.equal(pane.target, 'go2 rl lab3 ea:2.1');
  assert.equal(pane.tmuxPaneId, '%14');
  assert.equal(pane.isAi, true);
  assert.equal(pane.agentType, 'agy');
  assert.equal(pane.conversationId, '75dd1da9-6553-4f9a-a859-7891c291aed3');
  assert.equal(pane.appDataDir, '/home/researcher/.gemini/antigravity-cli');
  assert.equal(pane.vimMode, 'normal');
  assert.equal(pane.agentBusy, false);
  assert.deepEqual(pane.badges, ['40m timer']);
});

test('parseDfOutput parses and deduplicates mount points accurately', () => {
  const GiB = 1024 ** 3;
  const dfText = [
    'Filesystem 1024-blocks Used Available Capacity Mounted on',
    `/dev/nvme1n1p1 ${Math.round(7000 * GiB)} ${Math.round(6720 * GiB)} ${Math.round(280 * GiB)} 96% /data`,
    `/dev/nvme1n1p1 ${Math.round(7000 * GiB)} ${Math.round(6720 * GiB)} ${Math.round(280 * GiB)} 96% /data`,
    `/dev/nvme0n1p4 ${Math.round(500 * GiB)} ${Math.round(250 * GiB)} ${Math.round(250 * GiB)} 50% /`,
  ].join('\n');

  const disks = parseDfOutput(dfText);
  assert.equal(disks.length, 2);
  assert.deepEqual(disks[0], { mount: '/data', availGiB: 280, totalGiB: 7000, usedPct: 96 });
  assert.deepEqual(disks[1], { mount: '/', availGiB: 250, totalGiB: 500, usedPct: 50 });

  const tel = normalizeTelemetryPayload('gpu-node-a', {
    gpuCsv: '',
    appsCsv: '',
    psLines: '',
    disks: [
      { mount: '/data', availGiB: 288.4, totalGiB: 7097.2, usedPct: 96 },
      { mount: '/data', availGiB: 288.4, totalGiB: 7097.2, usedPct: 96 },
    ],
    panes: [],
  }, { collectedAt: '2026-12-16T18:20:00Z', latencyMs: 100 });
  assert.equal(tel.disks.length, 1);
  assert.equal(tel.disks[0].mount, '/data');
  assert.equal(tel.disks[0].usedPct, 96);
});

test('checkRemoteDiskSafety and queryPaneLive block injection BEFORE pasting when disk is nearly full', async () => {
  assert.equal(checkRemoteDiskSafety({ mount: '/data', availGiB: 288, usedPct: 96 }).ok, true);
  const lowAvail = checkRemoteDiskSafety({ mount: '/data', availGiB: 3.2, usedPct: 97 });
  assert.equal(lowAvail.ok, false);
  assert.ok(lowAvail.error.includes('已拦截实盘注入'));

  const highPct = checkRemoteDiskSafety({ mount: '/data', availGiB: 40, usedPct: 98.5 });
  assert.equal(highPct.ok, false);
  assert.ok(highPct.error.includes('只读解析'));

  // Verify queryPaneLive intercepts right after baseline and NEVER calls inject SSH command!
  let sshCalls = 0;
  const res = await queryPaneLive({
    host: 'gpu-node-a',
    target: 'go2:1.4',
    tmuxPaneId: '%32',
    agentType: 'agy',
    promptText: '检查状态',
    _execSsh: async () => {
      sshCalls += 1;
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify({
          found: true,
          pane: { tmuxPaneId: '%32', target: 'go2:1.4', currentCommand: 'agy', title: 'agy', cwd: '/data/go2' },
          conversationId: '85f1004a-dac2-415c-8336-9a23ca9a949c',
          diskInfo: { mount: '/data', availGiB: 1.5, totalGiB: 7097, usedPct: 99.8 },
          transcriptPath: null,
          transcriptSize: 0,
        }),
        stderr: '',
      };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(sshCalls, 1, 'Must NOT run injection SSH command when disk safety check fails');
  assert.ok(res.error.includes('远端磁盘空间不足'));
});

// ============================================================================
// 2. ai_querier.js pure helper & mocked pipeline tests
// ============================================================================

test('collapsePromptSingleLine and buildTaggedSingleLinePrompt produce clean single-line tagged prompts', () => {
  const multi = '第一行\n\t第二行\r\n  第三行\x00\x07  ';
  const collapsed = collapsePromptSingleLine(multi);
  assert.equal(collapsed, '第一行 第二行 第三行');
  assert.ok(!/[\r\n\t\x00-\x1f]/.test(collapsed));

  const tag = makeRequestTag('AbC123');
  assert.equal(tag, '[req:abc123]');

  const { prompt, reqTag } = buildTaggedSingleLinePrompt(multi, 'deadbe');
  assert.equal(reqTag, '[req:deadbe]');
  assert.equal(prompt, '第一行 第二行 第三行 [req:deadbe]');
});

test('extractAfterReqTag handles terminal line-wrapped request tags', () => {
  const cap = [
    'Prompt example <<<TRAIN_STATUS_JSON ... TRAIN_STATUS_JSON>>> [req:a1',
    'b2c3]',
    '<<<TRAIN_STATUS_JSON',
    '{"task_name":"Wrapped","status":"running"}',
    'TRAIN_STATUS_JSON>>>',
  ].join('\n');
  const after = extractAfterReqTag(cap, '[req:a1b2c3]');
  assert.ok(after !== null);
  assert.ok(after.includes('"task_name":"Wrapped"'));
  assert.ok(!after.includes('Prompt example'));
});

test('extractLatestTranscriptReply matches user reqTag and extracts sentinel reply', () => {
  const entries = [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'old question' },
    { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'old answer' },
    { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '状态汇报 [req:cafe01]' },
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '', tool_calls: [{ name: 'run_command' }] },
    {
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: `${SENTINEL_START}\n{"task_name":"Go2","status":"running"}\n${SENTINEL_END}`,
      tool_calls: [],
    },
  ];
  const rep = extractLatestTranscriptReply(entries, '[req:cafe01]');
  assert.equal(rep.foundUser, true);
  assert.equal(rep.userStepIndex, 3);
  assert.equal(rep.hasSentinel, true);
  assert.equal(rep.lastToolName, 'run_command');
  assert.ok(rep.readyCandidate.includes('"task_name":"Go2"'));
});

test('heuristicExtractReport extracts metrics, ETA, GPUs, stages, and badges cleanly', () => {
  const nowIso = '2026-12-16T18:00:00+08:00';
  const rep = heuristicExtractReport({
    host: 'gpu-node-a',
    target: 'g1:1.2',
    cwd: '/data/researcher/g1_moe',
    paneText: [
      'Stage 1 done, now Stage 2 running on CUDA_VISIBLE_DEVICES=1,2',
      'Learning iteration 1250/5000  4.5s/iter  Mean reward=31.42  ETA 3h 30m',
      '完成后进入终审评估',
    ].join('\n'),
    gpuContext: [
      { index: 1, utilPct: 98, memUsedMiB: 18000, memTotalMiB: 24564 },
      { index: 2, utilPct: 96, memUsedMiB: 17500, memTotalMiB: 24564 },
    ],
    badges: ['cron (every hour)'],
    nowIso,
  });

  assert.equal(rep.status, 'running');
  assert.deepEqual(rep.gpu_indices, [1, 2]);
  assert.equal(rep.metrics.current_step, 1250);
  assert.equal(rep.metrics.total_steps, 5000);
  assert.equal(rep.overall_progress_pct, 25);
  assert.equal(rep.metrics.speed, '4.5s/iter');
  assert.ok(rep.metrics.key_metric.includes('31.42'));
  assert.equal(rep.stages.length, 2);
  assert.equal(rep.stages[0].status, 'done');
  assert.equal(rep.stages[1].status, 'running');
  assert.ok(rep.overall_eta_iso !== null);
  assert.equal(rep.human_intervention.needed, true);
  assert.equal(rep.auto_supervision.has_timer_or_cron, true);
});

test('queryPaneReadOnly falls back gracefully to deterministic heuristic when local agy fails', async () => {
  const res = await queryPaneReadOnly({
    host: 'gpu-node-a',
    target: 'g1:1.2',
    tmuxPaneId: '%2',
    agentType: 'agy',
    gpuContext: [{ index: 2, name: 'RTX 4090', utilPct: 95, memUsedMiB: 16000, memTotalMiB: 24564, tempC: 70, processes: [] }],
    _execSsh: async () => ({
      ok: true,
      code: 0,
      stdout: JSON.stringify({
        found: true,
        pane: { tmuxPaneId: '%2', target: 'g1:1.2', currentCommand: 'agy', title: 'agy', cwd: '/data/g1_moe' },
        conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        paneCapture: 'Stage 1 running GPU 2 Learning iteration 2000/4000 5.0s/iter ETA 2h 30m',
        transcriptEntries: [],
        gpuSummaryFallback: '',
      }),
      stderr: '',
    }),
    _runLocalAgy: async () => ({ code: 1, stdout: '', stderr: 'simulated local agy failure' }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'readonly');
  assert.equal(res.parsed.overall_progress_pct, 50);
  assert.deepEqual(res.parsed.gpu_indices, [2]);
  assert.ok(res.parsed.risks_or_notes.includes('simulated local agy failure'));
});

// ============================================================================
// 3. Isolated REAL tmux injection safety tests (scratch session trainmon_selftest)
// ============================================================================

function runLocalBash(script) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-s'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        ok: code === 0,
        code: code ?? 1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        durationMs: 10,
      });
    });
    child.stdin.end(script.endsWith('\n') ? script : `${script}\n`);
  });
}

const hasTmux = spawnSync('which', ['tmux']).status === 0;

test('isolated tmux safety: single-line Chinese Unicode prompt pastes intact and parses reply', { skip: !hasTmux }, async () => {
  const sessionName = `trainmon_selftest_${process.pid}_std`;
  const tmpDir = makeTempDir();
  const capturedPromptPath = path.join(tmpDir, 'received_prompt.txt');
  const mockResponderPath = path.join(tmpDir, 'responder.py');

  // Interactive responder that reads a line from stdin (real PTY in tmux) and prints sentinel JSON
  fs.writeFileSync(
    mockResponderPath,
    `import json, sys, time
sys.stdout.write("Ready for status query\\n> ")
sys.stdout.flush()
line = sys.stdin.readline().rstrip("\\r\\n")
# Strip bracketed paste sequences if terminal emitted them
line = line.replace("\\x1b[200~", "").replace("\\x1b[201~", "")
with open(${JSON.stringify(capturedPromptPath)}, "w", encoding="utf-8") as f:
    f.write(line)
report = {
    "schema_version": 1,
    "task_name": "SelfTest 中文任务",
    "status": "running",
    "summary": "单行中文提示词完整接收",
    "gpu_indices": [0],
    "overall_progress_pct": 55,
    "overall_eta_iso": "2026-12-16T22:00:00+08:00",
    "stages": [{"id": "s1", "name": "阶段一", "status": "running", "progress_pct": 55}],
    "human_intervention": {"needed": False, "urgency": "none", "reason": "", "decision_options": []},
    "auto_supervision": {"has_timer_or_cron": False, "description": ""}
}
print("\\n<<<TRAIN_STATUS_JSON")
print(json.dumps(report, ensure_ascii=False))
print("TRAIN_STATUS_JSON>>>")
sys.stdout.flush()
time.sleep(10)
`,
    'utf8',
  );

  try {
    const mk = spawnSync('tmux', [
      'new-session', '-d', '-s', sessionName, '-x', '140', '-y', '40',
      'python3', mockResponderPath,
    ]);
    assert.equal(mk.status, 0, `Failed to start scratch tmux session: ${mk.stderr?.toString()}`);

    // Wait briefly for mock responder to display prompt
    await new Promise((r) => setTimeout(r, 350));

    const paneIdRes = spawnSync('tmux', ['list-panes', '-t', sessionName, '-F', '#{pane_id}']);
    const paneId = paneIdRes.stdout.toString('utf8').trim();
    assert.ok(paneId.startsWith('%'), `Expected tmux pane id, got ${paneId}`);

    const unicodePrompt = [
      '【只读状态汇报请求】检查中文与符号：引号"test"、单引号\'ok\'、$HOME、`cmd`、分号;',
      '请输出 <<<TRAIN_STATUS_JSON 和 TRAIN_STATUS_JSON>>> 包裹的 JSON。',
    ].join('\n');

    const res = await queryPaneLive({
      host: 'localhost-selftest',
      target: `${sessionName}:0.0`,
      tmuxPaneId: paneId,
      agentType: 'codex',
      promptText: unicodePrompt,
      timeoutMs: 15_000,
      _pollIntervalMs: 400,
      _execSsh: async (_host, script) => runLocalBash(script),
    });

    assert.equal(res.ok, true, `Expected live query success, got error: ${res.error}`);
    assert.equal(res.parsed.task_name, 'SelfTest 中文任务');
    assert.equal(res.parsed.overall_progress_pct, 55);

    const received = fs.readFileSync(capturedPromptPath, 'utf8');
    assert.ok(!received.includes('\n'), 'Injected prompt must be strictly single-line');
    assert.ok(received.includes('【只读状态汇报请求】检查中文与符号：引号"test"、单引号\'ok\'、$HOME、`cmd`、分号;'));
    assert.ok(/\[req:[0-9a-f]{6}\]$/.test(received), `Expected [req:<6hex>] suffix, got: ${received}`);
  } finally {
    spawnSync('tmux', ['kill-session', '-t', sessionName]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isolated tmux safety: agy vim-normal-mode TUI recovers via i without stray chars', { skip: !hasTmux }, async () => {
  const sessionName = `trainmon_selftest_${process.pid}_vim`;
  const tmpDir = makeTempDir();
  const receivedPath = path.join(tmpDir, 'vim_received.txt');
  const mockAgyPath = path.join(tmpDir, 'mock_agy_vim.py');

  // Simulates agy TUI in vim NORMAL mode: ignores bracketed paste in normal mode,
  // switches to INSERT on 'i' (showing '-- INSERT --'), accepts bracketed paste in insert mode,
  // and responds with sentinel JSON on Enter.
  fs.writeFileSync(
    mockAgyPath,
    `import json, os, select, sys, termios, tty

fd = sys.stdin.fileno()
old = termios.tcgetattr(fd)
tty.setraw(fd)

mode = "normal"
buf = ""
submitted = None

def render():
    os.write(1, b"\\x1b[2J\\x1b[H")
    lines = [
        "○ Thought for 4.2s",
        "Training running steadily.",
        "─" * 60,
        f"> {buf}",
        "─" * 60,
        ("-- INSERT -- ? for shortcuts" if mode == "insert" else "? for shortcuts"),
    ]
    if submitted is not None:
        lines = [
            f"User: {submitted}",
            "<<<TRAIN_STATUS_JSON",
            json.dumps({
                "schema_version": 1,
                "task_name": "Vim Recovery OK",
                "status": "running",
                "gpu_indices": [1],
                "overall_progress_pct": 80,
                "stages": [{"id": "s1", "name": "Train", "status": "running", "progress_pct": 80}],
                "human_intervention": {"needed": False, "urgency": "none", "reason": "", "decision_options": []},
                "auto_supervision": {"has_timer_or_cron": False, "description": ""}
            }, ensure_ascii=False),
            "TRAIN_STATUS_JSON>>>",
            "─" * 60,
            "> ",
            "─" * 60,
            "-- INSERT -- ? for shortcuts",
        ]
    os.write(1, ("\\r\\n".join(lines) + "\\r\\n").encode("utf-8"))

try:
    # Enable bracketed paste mode just like real agy TUI
    os.write(1, b"\\x1b[?2004h")
    render()
    raw_acc = b""
    deadline = 150
    for _ in range(deadline):
        r, _, _ = select.select([fd], [], [], 0.1)
        if not r:
            continue
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        raw_acc += chunk
        # Process bracketed paste sequences
        while b"\\x1b[200~" in raw_acc and b"\\x1b[201~" in raw_acc:
            s = raw_acc.index(b"\\x1b[200~")
            e = raw_acc.index(b"\\x1b[201~", s)
            pasted = raw_acc[s+6:e].decode("utf-8", "ignore")
            raw_acc = raw_acc[:s] + raw_acc[e+6:]
            if mode == "insert":
                buf += pasted
        if b"\\x1b[200~" in raw_acc:
            continue  # wait for closing 201~
        text = raw_acc.decode("utf-8", "ignore")
        raw_acc = b""
        for ch in text:
            if mode == "normal":
                if ch == "i":
                    mode = "insert"
            else:
                if ch in ("\\r", "\\n"):
                    submitted = buf
                    with open(${JSON.stringify(receivedPath)}, "w", encoding="utf-8") as f:
                        f.write(submitted)
                    buf = ""
                else:
                    buf += ch
        render()
finally:
    termios.tcsetattr(fd, termios.TCSADRAIN, old)
`,
    'utf8',
  );

  try {
    const mk = spawnSync('tmux', [
      'new-session', '-d', '-s', sessionName, '-x', '160', '-y', '40',
      'python3', mockAgyPath,
    ]);
    assert.equal(mk.status, 0, `Failed to start vim scratch session: ${mk.stderr?.toString()}`);

    await new Promise((r) => setTimeout(r, 400));

    const paneId = spawnSync('tmux', ['list-panes', '-t', sessionName, '-F', '#{pane_id}']).stdout.toString('utf8').trim();
    const res = await queryPaneLive({
      host: 'localhost-selftest',
      target: `${sessionName}:0.0`,
      tmuxPaneId: paneId,
      agentType: 'agy',
      promptText: '检查 Vim 普通模式恢复与中文粘贴',
      timeoutMs: 15_000,
      _pollIntervalMs: 400,
      _execSsh: async (_host, script) => runLocalBash(script),
    });

    assert.equal(res.ok, true, `Expected vim-normal recovery success, got error: ${res.error}`);
    assert.equal(res.parsed.task_name, 'Vim Recovery OK');
    const received = fs.readFileSync(receivedPath, 'utf8');
    assert.ok(
      received.startsWith('检查 Vim 普通模式恢复与中文粘贴 [req:'),
      `Must not prepend stray 'i' to prompt! Got: ${JSON.stringify(received)}`,
    );
  } finally {
    spawnSync('tmux', ['kill-session', '-t', sessionName]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Shadow Fork zero-pollution context harvesting unit tests
// ============================================================================

test('parseSwarmPlan and parseSwarmBoard extract plan summary and recent board posts', () => {
  const plan = parseSwarmPlan(JSON.stringify({
    goal: { title: 'MotionSim Shadow Reproduction', line: 'Reproduce #2 v2 through Stage 3' },
    tasks: { 'shadow-trainer-2': 'Run Stage 2C sniper 1250->1700u', verifier: 'Run v12 gate' },
    threads: [{ id: 't1', title: 'Stage 2C', goal: 'Reach 1700u with zero NaN' }],
  }));
  assert.ok(plan.includes('MotionSim Shadow Reproduction'));
  assert.ok(plan.includes('shadow-trainer-2'));
  assert.ok(plan.includes('Stage 2C'));
  assert.equal(parseSwarmPlan('{invalid json'), null);

  const boardRaw = [
    JSON.stringify({ seq: 1, agent: 'coordinator', time: '18:00', text: 'Start Stage 2C' }),
    'not-valid-json-line',
    JSON.stringify({ seq: 2, agent: 'shadow-trainer-2', time: '18:20', text: 'Progress 1628/1700u' }),
    JSON.stringify({ seq: 3, agent: 'shadow-trainer-2', time: '18:35', text: 'Progress 1675/1700u ETA 18:56' }),
  ].join('\n');

  const board = parseSwarmBoard(boardRaw, { maxPosts: 2 });
  assert.equal(board.totalParsed, 3);
  assert.equal(board.posts.length, 2);
  assert.equal(board.posts[0].seq, 2);
  assert.equal(board.posts[1].seq, 3);
  assert.ok(board.posts[1].text.includes('1675/1700u'));
});

test('selectRelevantSiblingPanes keeps training panes and excludes AI, nvitop, and idle shells', () => {
  const candidates = [
    { tmuxPaneId: '%32', target: 'go2:1.4', currentCommand: 'agy', title: 'agy', capture: 'Learning iteration 500/5000' },
    { tmuxPaneId: '%33', target: 'go2:1.5', currentCommand: 'nvitop', title: 'nvitop', capture: 'GPU 3 99% Learning iteration' },
    { tmuxPaneId: '%34', target: 'go2:1.6', currentCommand: 'zsh', title: 'zsh', capture: 'researcher@gpu-node-a:~$ ' },
    { tmuxPaneId: '%35', target: 'go2:1.7', currentCommand: 'zsh', title: 'zsh', capture: 'Gemini 4 Neon · high\n? for shortcuts' },
    {
      tmuxPaneId: '%10',
      target: 'go2:0.1',
      currentCommand: 'docker',
      title: 'train',
      capture: 'Learning iteration 640/5000\nMean reward: 36.5\nIteration time: 11.4s\nETA: 13:45:00',
    },
    {
      tmuxPaneId: '%11',
      target: 'go2:0.2',
      currentCommand: 'python3',
      title: 'eval',
      capture: 'Step 120/500 loss=0.032',
    },
  ];

  const { selected, paneTargets } = selectRelevantSiblingPanes(candidates, {
    targetPaneId: '%32',
    maxPanes: 4,
    maxTotalChars: 6000,
  });

  assert.deepEqual(paneTargets, ['go2:0.1', 'go2:0.2']);
  assert.ok(selected[0].snippet.includes('Learning iteration 640/5000'));
  assert.ok(!paneTargets.includes('go2:1.4'));
  assert.ok(!paneTargets.includes('go2:1.5'));
  assert.ok(!paneTargets.includes('go2:1.6'));
  assert.ok(!paneTargets.includes('go2:1.7'));
});

test('buildShadowForkMeta and queryPaneReadOnly fuse swarm + transcript + siblings + gpu into meta.sources', async () => {
  const metaCheck = buildShadowForkMeta({
    hasPane: true,
    transcriptTurns: 12,
    swarmPlan: 'Goal: test',
    swarmPosts: 5,
    siblingPanes: ['go2:0.1'],
    hasGpu: true,
    model: 'gemini-4-carbon-low',
  });
  assert.equal(metaCheck.engine, 'shadow-fork');
  assert.deepEqual(metaCheck.sources, ['pane', 'transcript', 'swarm', 'siblings', 'gpu']);

  let receivedPrompt = '';
  const res = await queryPaneReadOnly({
    host: 'gpu-node-c',
    target: 'motion_rl:1.1',
    tmuxPaneId: '%160',
    agentType: 'agy',
    gpuContext: [
      { index: 0, name: 'RTX 4090', utilPct: 99, memUsedMiB: 31200, memTotalMiB: 49140, tempC: 58, processes: [{ pid: 3317306, user: 'root', memMiB: 31000, etime: '03:10:00', cmd: 'python train_sniper.py' }] },
    ],
    _execSsh: async () => ({
      ok: true,
      code: 0,
      stdout: JSON.stringify({
        found: true,
        pane: { tmuxPaneId: '%160', target: 'motion_rl:1.1', currentCommand: 'agy', title: 'agy', cwd: '/workspace/motion_rl' },
        conversationId: '8e51bf5c-5201-4ee3-892f-919cede41f0a',
        appDataDir: '/root/.agy2-home/.gemini/antigravity-cli',
        paneCapture: 'Stage 2C sniper running',
        transcriptEntries: [
          { step: 10, role: 'assistant', at: '2026-12-16T18:00:00Z', content: 'Launched Stage 2C 1250->1700u' },
        ],
        swarmPlanRaw: JSON.stringify({ goal: { title: 'Shadow #2 v2' } }),
        swarmBoardLines: [
          JSON.stringify({ seq: 490, agent: 'shadow-trainer-2', time: '18:30', text: '1675/1700u ETA 18:56' }),
        ],
        artifactFiles: ['plan.md'],
        latestArtifact: { name: 'plan.md', content: 'Stage 2C -> Stage 3 -> v12 audit' },
        siblingCandidates: [
          { tmuxPaneId: '%162', target: 'motion_rl:1.2', currentCommand: 'python', title: 'sniper', capture: 'Learning iteration 1675/1700 Mean reward=42.1 ETA 00:15:00' },
        ],
        gpuSummaryFallback: '',
      }),
      stderr: '',
    }),
    _runLocalAgy: async (prompt) => {
      receivedPrompt = prompt;
      return {
        code: 0,
        stdout: JSON.stringify({
          structured_output: {
            schema_version: 1,
            reported_at: '2026-12-16T18:40:00+08:00',
            task_name: 'MotionSim #2 Shadow Fork',
            project: 'MotionRL',
            status: 'running',
            summary: 'Stage 2C sniper at 1675/1700u',
            gpu_indices: [0],
            overall_progress_pct: 74,
            overall_eta_iso: '2026-12-17T00:50:00+08:00',
            overall_eta_range: '明天 00:30-01:20',
            confidence: 'high',
            metrics: { current_step: 1675, total_steps: 1700, unit: 'update', speed: '33.2s/u', key_metric: 'reward=42.1' },
            stages: [{ id: 's2c', name: 'Stage 2C', status: 'running', progress_pct: 94, start_iso: null, eta_iso: '2026-12-16T18:56:00+08:00', duration_hours: 3.5, needs_human_after: false, note: '' }],
            human_intervention: { needed: true, urgency: 'upcoming', eta_iso: '2026-12-17T00:50:00+08:00', eta_window: '00:30-01:20', stage_id: 's3', reason: '终审后确认下一阶段', decision_options: ['Plan B Iter #7'] },
            auto_supervision: { has_timer_or_cron: true, description: 'Swarm 接力' },
            risks_or_notes: '',
          },
        }),
        stderr: '',
      };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'readonly');
  assert.equal(res.meta.engine, 'shadow-fork');
  assert.deepEqual(res.meta.sources, ['pane', 'transcript', 'swarm', 'siblings', 'gpu']);
  assert.equal(res.meta.transcriptTurns, 1);
  assert.equal(res.meta.swarmPosts, 1);
  assert.deepEqual(res.meta.siblingPanes, ['motion_rl:1.2']);
  assert.ok(receivedPrompt.includes('Shadow #2 v2'));
  assert.ok(receivedPrompt.includes('1675/1700u ETA 18:56'));
  assert.ok(receivedPrompt.includes('Learning iteration 1675/1700'));
});

test('queryPaneReadOnly emits structured trace steps via onProgress and persists meta.trace', async () => {
  const progressEvents = [];
  const res = await queryPaneReadOnly({
    host: 'gpu-node-a',
    target: 'go2:1.5',
    tmuxPaneId: '%353',
    agentType: 'agy',
    gpuContext: [
      { index: 3, name: 'RTX 4090', utilPct: 88, memUsedMiB: 22000, memTotalMiB: 24564, tempC: 55, processes: [{ pid: 1752207, user: 'researcher', memMiB: 21900, etime: '02:00:00', cmd: 'python train.py' }] },
    ],
    onProgress: (ev) => progressEvents.push(ev),
    _execSsh: async () => ({
      ok: true,
      code: 0,
      stdout: JSON.stringify({
        found: true,
        pane: { tmuxPaneId: '%353', target: 'go2:1.5', currentCommand: 'agy', title: 'agy', cwd: '/data/go2' },
        conversationId: '9ffc9781-82f8-4638-865b-94b5806f8b56',
        paneCapture: 'Swarm hopping diagnosis running',
        transcriptEntries: [{ step: 1, role: 'assistant', at: '2026-12-16T19:00:00Z', content: 'Checking stepping stones' }],
        swarmPlanRaw: JSON.stringify({ goal: { title: 'Go2 Stepping Stones' } }),
        swarmBoardLines: [JSON.stringify({ seq: 1, agent: 'verifier', time: '19:10', text: 'Mass check ok' })],
        siblingCandidates: [
          { tmuxPaneId: '%10', target: 'go2:0.1', currentCommand: 'docker', title: 'train', capture: 'Learning iteration 900/5000 Iteration time: 10.5s ETA: 11:00:00' },
        ],
      }),
      stderr: '',
    }),
    _runLocalAgy: async () => ({
      code: 0,
      stdout: JSON.stringify({
        structured_output: {
          schema_version: 1,
          reported_at: '2026-12-16T19:15:00+08:00',
          task_name: 'Go2 Stepping Stones',
          project: 'go2_rl_lab_dev',
          status: 'running',
          summary: '诊断进行中',
          gpu_indices: [3],
          overall_progress_pct: 50,
          overall_eta_iso: '2026-12-16T21:00:00+08:00',
          overall_eta_range: '今天 21:00',
          confidence: 'high',
          metrics: { current_step: 900, total_steps: 5000, unit: 'iter', speed: '10.5s/iter', key_metric: '' },
          stages: [{ id: 's1', name: 'Diagnosis', status: 'running', progress_pct: 50, start_iso: null, eta_iso: '2026-12-16T21:00:00+08:00', duration_hours: 2, needs_human_after: false, note: '' }],
          human_intervention: { needed: false, urgency: 'none', eta_iso: null, eta_window: null, stage_id: null, reason: '', decision_options: [] },
          auto_supervision: { has_timer_or_cron: true, description: 'Swarm' },
          risks_or_notes: '',
        },
      }),
      stderr: '',
    }),
  });

  assert.equal(res.ok, true);
  assert.ok(progressEvents.some((e) => e && typeof e === 'object' && Array.isArray(e.trace)), 'Expected structured { step, trace } progress updates');
  assert.ok(Array.isArray(res.meta.trace), 'Expected meta.trace array');
  assert.deepEqual(
    res.meta.trace.map((s) => s.id),
    ['ssh_harvest', 'prompt_fuse', 'sidecar_infer'],
  );
  assert.ok(Array.isArray(res.meta.trace[0].items) && res.meta.trace[0].items.length >= 2, 'Expected concrete harvest items[]');
  assert.equal(res.meta.trace[2].status, 'done');
});

test('site_assistant helpers parse stream-json, conversations list, and workspace diffs', () => {
  const initEvt = parseStreamJsonLine('{"event":"init","conversation_id":"9cfd4535-1111-2222-3333-444444444444","init":{"model":"gemini"}}');
  assert.equal(initEvt.kind, 'init');
  assert.equal(initEvt.conversationId, '9cfd4535-1111-2222-3333-444444444444');
  assert.equal(parseStreamJsonLine('Warning: AppArmor disabled'), null);

  const convs = parseConversationsListOutput([
    'ID                                    SIZE    STEPS  MODIFIED          AGE   TITLE',
    '11111111-1111-1111-1111-111111111111  12KB    4      2026-12-15 10:00  1d    Older Chat',
    '33333333-3333-3333-3333-333333333333  5KB     2      2026-12-16 19:05  1m    你正在作为目标训练监工 AI...',
    '22222222-2222-2222-2222-222222222222  48KB    22     2026-12-16 19:00  5m    Server Training ETA Dashboard',
  ].join('\n'));
  assert.equal(convs.length, 2, 'Internal Shadow Fork helper chat should be filtered out');
  assert.equal(convs[0].conversationId, '22222222-2222-2222-2222-222222222222');
  assert.equal(convs[0].title, 'Server Training ETA Dashboard');

  const before = new Map([['public/css/app.css', { mtimeMs: 1000, size: 100 }], ['src/server.js', { mtimeMs: 1000, size: 200 }]]);
  const after = new Map([['public/css/app.css', { mtimeMs: 2000, size: 120 }], ['src/server.js', { mtimeMs: 1000, size: 200 }]]);
  const diff = diffWorkspaceSnapshots(before, after);
  assert.equal(diff.touchedFrontend, true);
  assert.equal(diff.touchedBackend, false);
});

test('RFC 6455 WebSocket helpers: computeWsAcceptKey, encodeWsFrame, decodeWsFrames (masked, extended length, partial chunks)', () => {
  // Official RFC 6455 Section 4.2.2 test vector
  assert.equal(
    computeWsAcceptKey('dGhlIHNhbXBsZSBub25jZQ=='),
    's3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
  );

  // Text & binary encode/decode round-trip (short <126 bytes and extended 16-bit >=126 bytes)
  const textFrame = encodeWsFrame('{"type":"meta","conversationId":"abc"}');
  const binPayload = Buffer.alloc(300, 0x41);
  const binFrame = encodeWsFrame(binPayload);
  const combined = Buffer.concat([textFrame, binFrame]);

  // Split mid-second-frame to test partial chunk buffering
  const splitAt = textFrame.length + 10;
  const part1 = decodeWsFrames(combined.subarray(0, splitAt));
  assert.equal(part1.frames.length, 1);
  assert.equal(part1.frames[0].opcode, 0x1);
  assert.equal(part1.frames[0].text, '{"type":"meta","conversationId":"abc"}');
  assert.equal(part1.remaining.length, 10);

  const part2 = decodeWsFrames(Buffer.concat([part1.remaining, combined.subarray(splitAt)]));
  assert.equal(part2.frames.length, 1);
  assert.equal(part2.frames[0].opcode, 0x2);
  assert.deepEqual(part2.frames[0].payload, binPayload);
  assert.equal(part2.remaining.length, 0);

  // Masked client-to-server UTF-8 frame (including Chinese text)
  const msg = Buffer.from('{"type":"input","data":"/model\\r中文"}', 'utf8');
  const maskKey = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
  const maskedPayload = Buffer.alloc(msg.length);
  for (let i = 0; i < msg.length; i += 1) maskedPayload[i] = msg[i] ^ maskKey[i & 3];
  const clientFrame = Buffer.concat([
    Buffer.from([0x81, 0x80 | msg.length]),
    maskKey,
    maskedPayload,
  ]);
  const dec = decodeWsFrames(clientFrame);
  assert.equal(dec.frames.length, 1);
  assert.equal(dec.frames[0].masked, true);
  assert.equal(dec.frames[0].text, '{"type":"input","data":"/model\\r中文"}');
});

test('Shadow Fork sub-task scoping: prioritizes preferred trainTarget sibling and injects strict GPU isolation block', () => {
  const { selected, paneTargets } = selectRelevantSiblingPanes(
    [
      { target: 'g1:2.1', tmuxPaneId: '%1', currentCommand: 'docker', title: 'docker', capture: 'Learning iteration 500/8000\nIteration time: 6.5s\nETA: 12:00:00' },
      { target: 'g1:2.3', tmuxPaneId: '%3', currentCommand: 'docker', title: 'docker', capture: 'user@gpu-node-a:~/workspace/g1_rl_lab$' },
    ],
    { preferredTarget: 'g1:2.3', maxPanes: 2 },
  );
  assert.equal(paneTargets[0], 'g1:2.3', 'Preferred trainTarget must rank first even before training stdout appears');
  assert.equal(selected[0].target, 'g1:2.3');

  const prompt = formatShadowForkPrompt({
    nowIso: '2026-12-18T11:40:00+08:00',
    host: 'gpu-node-a',
    target: 'g1:1.4',
    tmuxPaneId: '%333',
    agentType: 'agy',
    siblingPanes: selected,
    taskLabel: 'G1 Skill-MoE SymMapFormer',
    taskScope: '仅追踪 GPU 2 SymMapFormer 独立训练',
    gpuHints: [2],
    trainTarget: 'g1:2.3',
  });
  assert.ok(prompt.includes('当前监控子任务范围'), 'Expected explicit sub-task scope header');
  assert.ok(prompt.includes('专属 GPU 绑定: [2]'), 'Expected GPU hint isolation text');
  assert.ok(prompt.includes('★本子任务专属训练窗格'), 'Expected dedicated sibling marker for trainTarget');
  assert.ok(prompt.includes('仅追踪 GPU 2 SymMapFormer 独立训练'), 'Expected custom taskScope text');
});

test('site_terminal waitForProcessAndLockRelease waits for short-lived child exit & lock release and times out gracefully (#198)', async () => {
  const dir = makeTempDir('trainmon-lock-');
  const presenceDir = path.join(dir, 'presence');
  fs.mkdirSync(presenceDir, { recursive: true });
  const convId = '11111111-2222-3333-4444-555555555555';
  const lockPath = path.join(presenceDir, `${convId}.lock`);
  fs.writeFileSync(lockPath, 'lock', 'utf8');

  let lingeringChild = null;
  try {
    // 1. Short-lived child holds presence/<convId>.lock for ~220ms then exits cleanly
    const shortChild = spawn(
      process.execPath,
      [
        '-e',
        `const fs = require('fs'); const fd = fs.openSync(${JSON.stringify(lockPath)}, 'r'); process.stdout.write('READY\\n'); setTimeout(() => { fs.closeSync(fd); process.exit(0); }, 220);`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise((resolve, reject) => {
      shortChild.once('error', reject);
      shortChild.stdout.once('data', () => resolve());
    });

    // While alive, findPidsHoldingConversationLock must detect shortChild.pid and honor excludePids
    const holders = findPidsHoldingConversationLock(convId);
    assert.ok(holders.includes(shortChild.pid), `Expected holders to include ${shortChild.pid}, got ${JSON.stringify(holders)}`);
    const excluded = findPidsHoldingConversationLock(convId, { excludePids: [shortChild.pid] });
    assert.ok(!excluded.includes(shortChild.pid), 'excludePids must filter out excluded PID');

    const resExit = await waitForProcessAndLockRelease({
      oldPids: [shortChild.pid],
      conversationId: convId,
      timeoutMs: 3000,
      pollMs: 40,
      sigtermAfterMs: 1500,
      settleMs: 80,
    });
    assert.equal(resExit.released, true, `Expected clean release, got ${JSON.stringify(resExit)}`);
    assert.equal(resExit.timedOut, false);
    assert.deepEqual(resExit.remainingOldPids, []);
    assert.deepEqual(resExit.externalLockPids, []);
    assert.ok(resExit.durationMs >= 180, `Expected waitForProcessAndLockRelease to wait for child exit + settle, got ${resExit.durationMs}ms`);

    // 2. Lingering child that ignores timeout window must time out gracefully without hanging
    lingeringChild = spawn(
      process.execPath,
      ['-e', 'process.stdout.write("ALIVE\\n"); setInterval(() => {}, 1000);'],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise((resolve, reject) => {
      lingeringChild.once('error', reject);
      lingeringChild.stdout.once('data', () => resolve());
    });

    const t0 = Date.now();
    const resTimeout = await waitForProcessAndLockRelease({
      oldPids: [lingeringChild.pid],
      conversationId: null,
      timeoutMs: 260,
      pollMs: 40,
      sigtermAfterMs: 5000, // do not kill inside timeout window so we test graceful timeout
      settleMs: 50,
    });
    const elapsed = Date.now() - t0;
    assert.equal(resTimeout.released, false);
    assert.equal(resTimeout.timedOut, true);
    assert.ok(resTimeout.remainingOldPids.includes(lingeringChild.pid));
    assert.ok(elapsed >= 220 && elapsed < 1500, `Timeout duration out of bounds: ${elapsed}ms`);
  } finally {
    if (lingeringChild && lingeringChild.pid) {
      try { process.kill(lingeringChild.pid, 'SIGKILL'); } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
