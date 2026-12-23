import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SUPPORTED_LOCALES,
  MESSAGES,
  normalizeLocale,
  resolveLocale,
  getLang,
  setLang,
  t,
  localizeBackendMessage,
} from '../public/js/i18n.js';
import {
  formatExactClock,
  formatCountdown,
  formatRelativeAge,
} from '../public/js/api.js';
import {
  renderUrgentStrip,
  renderServerToc,
  renderServersSection,
  renderGpuOverviewPopover,
  renderGpuPopover,
  renderDetailDrawer,
  renderServersModal,
  renderSettingsModal,
  renderAutoQueryMenuHtml,
  renderAssistantTerminalShell,
} from '../public/js/components.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');

function extractPlaceholders(str) {
  const matches = String(str).match(/\{[a-zA-Z0-9_]+\}/g) || [];
  return [...new Set(matches)].sort();
}

test('i18n dictionaries have 100% key parity, non-empty strings, and identical placeholders', () => {
  assert.deepEqual(SUPPORTED_LOCALES, ['zh-CN', 'en']);
  const zhKeys = Object.keys(MESSAGES['zh-CN']).sort();
  const enKeys = Object.keys(MESSAGES.en).sort();

  assert.ok(zhKeys.length > 200, `Expected rich dictionary, got ${zhKeys.length} keys`);
  assert.deepEqual(enKeys, zhKeys, 'zh-CN and en dictionaries must have identical key sets');

  for (const key of zhKeys) {
    const zhVal = MESSAGES['zh-CN'][key];
    const enVal = MESSAGES.en[key];
    assert.equal(typeof zhVal, 'string', `zh-CN[${key}] must be a string`);
    assert.equal(typeof enVal, 'string', `en[${key}] must be a string`);
    assert.ok(zhVal.trim().length > 0, `zh-CN[${key}] must not be empty`);
    assert.ok(enVal.trim().length > 0, `en[${key}] must not be empty`);

    // English translations (except explicit native script hint for switching to Chinese) must not leak Chinese
    if (key !== 'topbar.langZhTitle') {
      assert.ok(
        !/[\u4e00-\u9fff]/.test(enVal),
        `en[${key}] unexpectedly contains Chinese characters: ${enVal}`
      );
    }

    assert.deepEqual(
      extractPlaceholders(enVal),
      extractPlaceholders(zhVal),
      `Placeholder mismatch for key "${key}": zh=${zhVal} vs en=${enVal}`
    );
  }
});

test('normalizeLocale and resolveLocale honor URL ?lang= > localStorage > navigator.language', () => {
  assert.equal(normalizeLocale('zh'), 'zh-CN');
  assert.equal(normalizeLocale('zh-CN'), 'zh-CN');
  assert.equal(normalizeLocale('zh_TW'), 'zh-CN');
  assert.equal(normalizeLocale('en'), 'en');
  assert.equal(normalizeLocale('en-US'), 'en');
  assert.equal(normalizeLocale('fr-FR'), null);
  assert.equal(normalizeLocale(''), null);

  // 1. URL overrides localStorage and navigator.language
  assert.equal(
    resolveLocale({ search: '?lang=en', stored: 'zh-CN', navigatorLang: 'zh-CN' }),
    'en'
  );
  assert.equal(
    resolveLocale({ search: '?foo=1&lang=zh-CN', stored: 'en', navigatorLang: 'en-US' }),
    'zh-CN'
  );
  assert.equal(
    resolveLocale({ search: '?lang=zh', stored: 'en', navigatorLang: 'en-US' }),
    'zh-CN'
  );

  // 2. localStorage overrides navigator.language when URL has no valid ?lang=
  assert.equal(
    resolveLocale({ search: '?lang=invalid', stored: 'zh-CN', navigatorLang: 'en-US' }),
    'zh-CN'
  );
  assert.equal(
    resolveLocale({ search: '', stored: 'en', navigatorLang: 'zh-CN' }),
    'en'
  );

  // 3. Fallback to navigator.language (zh* -> zh-CN, else en)
  assert.equal(resolveLocale({ search: '', stored: null, navigatorLang: 'zh-CN' }), 'zh-CN');
  assert.equal(resolveLocale({ search: '', stored: null, navigatorLang: 'zh-Hans' }), 'zh-CN');
  assert.equal(resolveLocale({ search: '', stored: null, navigatorLang: 'en-US' }), 'en');
  assert.equal(resolveLocale({ search: '', stored: null, navigatorLang: 'ja-JP' }), 'en');
  assert.equal(resolveLocale({ search: '', stored: null, navigatorLang: '' }), 'en');
});

test('t(), setLang(), time formatters, and localizeBackendMessage switch cleanly between en and zh-CN', () => {
  const prev = getLang();
  try {
    const nowMs = Date.parse('2026-12-23T15:00:00+08:00');
    const inTwoHours = Date.parse('2026-12-23T17:00:00+08:00');
    const overdue = Date.parse('2026-12-23T14:55:00+08:00');
    const threeMinAgo = Date.parse('2026-12-23T14:57:00+08:00');

    setLang('en');
    assert.equal(getLang(), 'en');
    assert.equal(t('topbar.queryAll'), 'Query All');
    assert.equal(t('topbar.queryAllBusy', { remaining: 2, total: 5 }), 'Querying · 2/5');
    assert.ok(formatExactClock(inTwoHours, nowMs).startsWith('Today '));
    assert.ok(formatCountdown(overdue, nowMs).text.startsWith('Overdue '));
    assert.equal(formatRelativeAge(threeMinAgo, nowMs), '3m ago');
    assert.equal(
      localizeBackendMessage('无法通过 SSH 连接 gpu-cluster-a'),
      'Unable to connect to gpu-cluster-a via SSH'
    );
    assert.equal(
      localizeBackendMessage('AI 报告确认训练任务异常失败，请检查日志'),
      t('queue.reasonFailedFallback')
    );

    setLang('zh-CN');
    assert.equal(getLang(), 'zh-CN');
    assert.equal(t('topbar.queryAll'), '询问全部进度');
    assert.equal(t('topbar.queryAllBusy', { remaining: 2, total: 5 }), '询问中 · 剩 2/5');
    assert.ok(formatExactClock(inTwoHours, nowMs).startsWith('今天 '));
    assert.ok(formatCountdown(overdue, nowMs).text.startsWith('已超 '));
    assert.equal(formatRelativeAge(threeMinAgo, nowMs), '3 分钟前');
    assert.equal(
      localizeBackendMessage('无法通过 SSH 连接 gpu-cluster-a'),
      '无法通过 SSH 连接 gpu-cluster-a'
    );
  } finally {
    setLang(prev);
  }
});

test('all data-i18n* keys referenced in index.html exist in both dictionaries and topbar uses single-button toggles', () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const keys = new Set();
  for (const m of html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) {
    keys.add(m[1]);
  }
  assert.ok(keys.size >= 20, `Expected >= 20 data-i18n attributes in index.html, found ${keys.size}`);
  for (const key of keys) {
    assert.ok(key in MESSAGES['zh-CN'], `Missing zh-CN key referenced by index.html: ${key}`);
    assert.ok(key in MESSAGES.en, `Missing en key referenced by index.html: ${key}`);
  }

  // Verify single-button language & theme toggles (Token Usage convention) + gear settings icon
  assert.match(html, /<button[^>]*id="lang-toggle"[^>]*>中文<\/button>/);
  assert.match(html, /<button[^>]*id="theme-toggle"[^>]*>/);
  assert.ok(!html.includes('data-lang-opt='), 'lang-toggle must be a single button, not segmented');
  assert.ok(!html.includes('data-theme-opt='), 'theme-toggle must be a single icon button, not segmented');
  assert.ok(html.includes('M12.22 2h-.44'), 'Settings button must retain gear/cog SVG');
});

test('all core components render with zero untranslated Chinese characters in English mode', () => {
  const prev = getLang();
  const nowMs = Date.parse('2026-12-23T15:00:00+08:00');
  const state = {
    config: {
      pollIntervalSec: 15,
      alertLeadMinutes: 60,
      defaultPromptTemplate: 'Return JSON for {{HOST}} {{TARGET}} at {{CURRENT_TIME_ISO}}',
      promptTemplate: 'Return JSON for {{HOST}} {{TARGET}} at {{CURRENT_TIME_ISO}}',
      servers: [{ host: 'gpu-cluster-a', label: 'Cluster A · 8x RTX 4090', enabled: true }],
      pinnedPanes: [
        {
          paneKey: 'gpu-cluster-a::vlm:1.1',
          host: 'gpu-cluster-a',
          target: 'vlm:1.1',
          label: 'VLM SFT',
          autoQueryMinutes: 60,
        },
      ],
    },
    sshConfigHosts: ['gpu-cluster-a', 'gpu-cluster-b'],
    telemetry: {
      'gpu-cluster-a': {
        host: 'gpu-cluster-a',
        reachable: true,
        latencyMs: 12,
        collectedAt: '2026-12-23T14:59:50+08:00',
        disks: [{ mount: '/data', availGiB: 420, totalGiB: 2048, usedPct: 79.5 }],
        gpus: [
          {
            index: 0,
            name: 'NVIDIA GeForce RTX 4090',
            utilPct: 96,
            memUsedMiB: 21500,
            memTotalMiB: 24564,
            tempC: 71,
            powerW: 380,
            powerLimitW: 450,
            processes: [{ pid: 1234, type: 'C', user: 'trainer', memMiB: 21000, etime: '02:10:00', cmd: 'python3 train.py' }],
          },
        ],
        panes: [
          {
            paneKey: 'gpu-cluster-a::vlm:1.1',
            target: 'vlm:1.1',
            isAi: true,
            agentType: 'agy',
            cwd: '/data/projects/vlm',
            badges: ['cron 30m'],
            previewLines: ['Step 3600/5000 loss=0.41'],
          },
        ],
      },
    },
    reports: {
      'gpu-cluster-a::vlm:1.1': {
        ok: true,
        mode: 'readonly',
        finishedAt: '2026-12-23T14:58:00+08:00',
        durationMs: 2100,
        meta: {
          engine: 'shadow-fork',
          sources: ['pane', 'transcript', 'gpu'],
          transcriptTurns: 12,
          trace: [{ id: 'harvest', title: 'Harvest context', status: 'done', durationMs: 220, detail: 'Collected pane & GPU' }],
        },
        parsed: {
          reported_at: '2026-12-23T14:58:00+08:00',
          task_name: 'VLM SFT',
          project: 'multimodal-sft',
          status: 'running',
          summary: 'Stage 2 progressing steadily.',
          gpu_indices: [0],
          overall_progress_pct: 72,
          overall_eta_iso: '2026-12-23T16:30:00+08:00',
          overall_eta_range: '~1h 30m remaining',
          confidence: 'high',
          metrics: { current_step: 3600, total_steps: 5000, unit: 'step', speed: '4.1s/step', key_metric: 'loss=0.41' },
          stages: [
            { id: 's1', name: 'Warmup', status: 'done', progress_pct: 100, start_iso: '2026-12-23T10:00:00+08:00', eta_iso: '2026-12-23T12:00:00+08:00' },
            { id: 's2', name: 'Full SFT', status: 'running', progress_pct: 72, start_iso: '2026-12-23T12:00:00+08:00', eta_iso: '2026-12-23T15:40:00+08:00', needs_human_after: true },
          ],
          human_intervention: {
            needed: true,
            urgency: 'soon',
            eta_iso: '2026-12-23T15:40:00+08:00',
            reason: 'Inspect validation samples before Stage 3',
            decision_options: ['Proceed to eval', 'Continue training'],
          },
        },
      },
    },
    queryStatus: {},
    interventionStates: {},
    alerts: [
      {
        id: 'intervention:gpu-cluster-a::vlm:1.1',
        type: 'intervention',
        host: 'gpu-cluster-a',
        paneKey: 'gpu-cluster-a::vlm:1.1',
        target: 'vlm:1.1',
        title: '需人工介入',
        message: '该任务需要人工确认或切换阶段',
        etaIso: '2026-12-23T15:40:00+08:00',
      },
    ],
    handledAlerts: [],
  };

  try {
    setLang('en');
    const chunks = {
      urgent: renderUrgentStrip(state, {}, nowMs),
      toc: renderServerToc(state, {}),
      servers: renderServersSection(state, nowMs),
      gpuOverview: renderGpuOverviewPopover(state, nowMs),
      gpuPopover: renderGpuPopover({
        host: 'gpu-cluster-a',
        gpu: state.telemetry['gpu-cluster-a'].gpus[0],
        boundTasks: [{ paneKey: 'gpu-cluster-a::vlm:1.1', taskName: 'VLM SFT' }],
      }),
      drawer: renderDetailDrawer('gpu-cluster-a::vlm:1.1', state, nowMs),
      serversModal: renderServersModal(state, { selectedHost: 'ALL', onlyAi: true, search: '' }),
      settingsModal: renderSettingsModal(state, { notifyPermission: 'default', notifyEnabled: false }),
      autoQueryMenu: renderAutoQueryMenuHtml(60),
      terminalShell: renderAssistantTerminalShell({ wsStatus: 'connected', conversationId: 'abcdef123456' }, nowMs),
    };

    for (const [name, html] of Object.entries(chunks)) {
      const match = html.match(/[\u4e00-\u9fff]+/);
      assert.equal(
        match,
        null,
        `English render of "${name}" leaked Chinese text: "${match?.[0]}"`
      );
    }

    // Verify ZH mode renders Chinese labels cleanly
    setLang('zh-CN');
    assert.ok(renderUrgentStrip(state, {}, nowMs).includes('消息队列'));
    assert.ok(renderServerToc(state, {}).includes('全局时间线'));
    assert.ok(renderServersSection(state, nowMs).includes('询问当前进度'));
    assert.ok(renderSettingsModal(state, {}).includes('Prompt 模板与提醒设置'));
  } finally {
    setLang(prev);
  }
});
