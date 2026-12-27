import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatLocalIso,
  makePaneKey,
  parseAiReport,
  parsePaneKey,
  renderPrompt,
} from './schema.js';
import { createStore, PROJECT_ROOT } from './store.js';
import {
  collectHostTelemetry,
  ensureSshControlDir,
} from './ssh_collector.js';
import {
  queryPaneLive,
  queryPaneReadOnly,
} from './ai_querier.js';
import { createSiteAssistant } from './site_assistant.js';
import {
  createSiteTerminal,
  MAX_PASTE_IMAGE_BYTES,
  normalizeImageMimeType,
} from './site_terminal.js';
import {
  buildCompressedEntry,
  createSseWriter,
  createStaticAssetServer,
  sendCompressedJson,
  sha256Short,
} from './http_opt.js';
import {
  NO_CHANGE,
  advanceUnchangedTelemetryEtimes,
  applyStatePatch,
  computeStatePatch,
  deepEqual,
  parseEtimeSeconds,
} from '../public/js/state_delta.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_JSON_BODY_BYTES = 36 * 1024 * 1024;
const HOST_NAME_RE = /^[a-zA-Z0-9._:@-]+$/;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

export function isReportAllCompleted(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  const hasStages = Array.isArray(parsed.stages) && parsed.stages.length > 0;
  if (hasStages) {
    const allStagesTerminal = parsed.stages.every(
      (s) => s && (s.status === 'done' || s.status === 'skipped'),
    );
    if (!allStagesTerminal) return false;
    return parsed.status !== 'running' && parsed.status !== 'failed';
  }
  return parsed.status === 'completed';
}

function getLastStage(parsed) {
  if (!Array.isArray(parsed?.stages) || parsed.stages.length === 0) return null;
  return parsed.stages[parsed.stages.length - 1] || null;
}

function getCompletedIso(parsed, env) {
  const lastStage = getLastStage(parsed);
  return (
    lastStage?.eta_iso
    || parsed?.overall_eta_iso
    || parsed?.reported_at
    || env?.finishedAt
    || null
  );
}

function resolveAckForEtaIso(env) {
  const parsed = env?.parsed;
  const lastStage = getLastStage(parsed);
  return (
    parsed?.human_intervention?.eta_iso
    || lastStage?.eta_iso
    || parsed?.overall_eta_iso
    || parsed?.reported_at
    || env?.finishedAt
    || null
  );
}

export function computeAlertBuckets({
  config,
  telemetry = {},
  reports = {},
  interventionStates = {},
  nowMs = Date.now(),
} = {}) {
  const alerts = [];
  const handledAlerts = [];
  const nowIso = formatLocalIso(new Date(nowMs));
  const leadMinutes = Number(config?.alertLeadMinutes) > 0
    ? Number(config.alertLeadMinutes)
    : 60;

  // 1. Host unreachable alerts
  for (const server of config?.servers || []) {
    if (server.enabled === false) continue;
    const hostTel = telemetry[server.host];
    if (hostTel && hostTel.reachable === false) {
      alerts.push({
        id: `host_down:${server.host}`,
        type: 'host_down',
        severity: 'critical',
        host: server.host,
        paneKey: null,
        target: null,
        taskName: server.label || server.host,
        title: '服务器失联',
        message: hostTel.error || `无法通过 SSH 连接 ${server.host}`,
        etaIso: null,
        minutesUntil: null,
        stageId: null,
        decisionOptions: [],
        gpuIndices: [],
        createdAt: hostTel.collectedAt || nowIso,
      });
    }
  }

  // 2. Per-pinned-pane alerts (task_failed, intervention, completed, completion) + handledAlerts
  // Note: Idle bound GPUs normally indicate a training stage finished cleanly rather than an OOM crash,
  // so we never emit false-alarm gpu_drop OOM alerts; instead background auto Shadow Fork verifies status,
  // and critical error alerts fire only when a report explicitly confirms status === 'failed'.
  for (const pane of config?.pinnedPanes || []) {
    const env = reports[pane.paneKey];
    const parsed = env?.parsed;
    if (!parsed || typeof parsed !== 'object') continue;

    const taskName = parsed.task_name || pane.label || pane.target;
    const hostTel = telemetry[pane.host];
    const gpuIndices = Array.isArray(parsed.gpu_indices) ? parsed.gpu_indices : [];
    const ist = interventionStates[pane.paneKey];
    const snoozeMs = ist && ist.status === 'snoozed' && ist.snoozeUntil
      ? Date.parse(ist.snoozeUntil)
      : Number.NaN;
    const isSnoozed = !Number.isNaN(snoozeMs) && snoozeMs > nowMs;

    const allCompleted = isReportAllCompleted(parsed);
    const lastStage = getLastStage(parsed);
    const completedIso = allCompleted ? getCompletedIso(parsed, env) : null;
    const hi = parsed.human_intervention;

    // Helper: check if all bound GPUs are currently idle with no active compute processes
    const boundGpus = (
      gpuIndices.length > 0
      && hostTel
      && hostTel.reachable === true
      && Array.isArray(hostTel.gpus)
      && hostTel.gpus.length > 0
    )
      ? gpuIndices
          .map((idx) => hostTel.gpus.find((g) => Number(g.index) === Number(idx)))
          .filter(Boolean)
      : [];
    const boundGpusAllIdleNoProcs = boundGpus.length > 0
      && boundGpus.every(
        (g) => Number(g.utilPct) < 5
          && Number(g.memUsedMiB) < 1500
          && (!Array.isArray(g.processes) || g.processes.length === 0),
      );

    // 2a. Confirmed task failure alert (ONLY when AI report explicitly confirms status === 'failed')
    if (parsed.status === 'failed') {
      alerts.push({
        id: `task_failed:${pane.paneKey}:${env.finishedAt || parsed.reported_at || 'failed'}`,
        type: 'task_failed',
        severity: 'critical',
        host: pane.host,
        paneKey: pane.paneKey,
        target: pane.target,
        taskName,
        title: '任务异常失败',
        message: parsed.risks_or_notes || parsed.summary || 'AI 报告确认训练任务异常失败，请检查日志',
        etaIso: null,
        minutesUntil: null,
        stageId: null,
        decisionOptions: [],
        gpuIndices: [...gpuIndices],
        createdAt: env.finishedAt || nowIso,
      });
    }

    let emittedHandledForPane = false;
    const reportRefIso = parsed.reported_at || env.finishedAt || null;
    const reportRefMs = reportRefIso ? Date.parse(reportRefIso) : Number.NaN;
    const handledAtMs = ist?.updatedAt ? Date.parse(ist.updatedAt) : Number.NaN;
    const handledCoversReport = !Number.isNaN(handledAtMs)
      && (Number.isNaN(reportRefMs) || handledAtMs >= reportRefMs);
    const legacyNoEtaHandled = !ist?.forEtaIso
      && (!ist?.updatedAt || handledCoversReport);

    // 2b. Human intervention alerts (and handled interventions)
    if (hi && hi.needed === true) {
      const isInterventionHandled = Boolean(
        ist
        && ist.status === 'handled'
        && (
          legacyNoEtaHandled
          || (hi.eta_iso && ist.forEtaIso === hi.eta_iso)
          || (completedIso && ist.forEtaIso === completedIso)
          || (!hi.eta_iso && handledCoversReport)
        ),
      );

      const etaMs = hi.eta_iso ? Date.parse(hi.eta_iso) : Number.NaN;
      const hasValidEta = !Number.isNaN(etaMs);
      const minutesUntil = hasValidEta
        ? Math.round(((etaMs - nowMs) / 60000) * 10) / 10
        : null;

      if (isInterventionHandled) {
        emittedHandledForPane = true;
        handledAlerts.push({
          id: `handled:intervention:${pane.paneKey}:${hi.eta_iso || 'now'}`,
          type: 'intervention',
          severity: 'info',
          host: pane.host,
          paneKey: pane.paneKey,
          target: pane.target,
          taskName,
          title: '需人工介入',
          message: hi.reason || '该任务需要人工确认或切换阶段',
          etaIso: hi.eta_iso || null,
          minutesUntil,
          stageId: hi.stage_id || null,
          decisionOptions: Array.isArray(hi.decision_options) ? [...hi.decision_options] : [],
          gpuIndices: [...gpuIndices],
          handledAt: ist.updatedAt || nowIso,
          note: ist.note || '',
          createdAt: env.finishedAt || nowIso,
        });
      } else if (!isSnoozed) {
        const isDue = (hasValidEta && minutesUntil <= leadMinutes)
          || (!hasValidEta && (hi.urgency === 'now' || parsed.status === 'waiting_human'));

        if (isDue) {
          const isCritical = (minutesUntil !== null && minutesUntil <= 30)
            || hi.urgency === 'now'
            || parsed.status === 'waiting_human';
          alerts.push({
            id: `intervention:${pane.paneKey}:${hi.eta_iso || 'now'}`,
            type: 'intervention',
            severity: isCritical ? 'critical' : 'warning',
            host: pane.host,
            paneKey: pane.paneKey,
            target: pane.target,
            taskName,
            title: minutesUntil !== null && minutesUntil <= 0 ? '待人工介入（已到期）' : '需人工介入',
            message: hi.reason || '该任务需要人工确认或切换阶段',
            etaIso: hi.eta_iso || null,
            minutesUntil,
            stageId: hi.stage_id || null,
            decisionOptions: Array.isArray(hi.decision_options) ? [...hi.decision_options] : [],
            gpuIndices: [...gpuIndices],
            createdAt: env.finishedAt || nowIso,
          });
        }
      }
    }

    // 2c. All-completed task alerts (and handled completed tasks)
    if (allCompleted) {
      const completedMs = completedIso ? Date.parse(completedIso) : Number.NaN;
      const completedMinutesUntil = !Number.isNaN(completedMs)
        ? Math.round(((completedMs - nowMs) / 60000) * 10) / 10
        : null;
      const isCompletedHandled = Boolean(
        ist
        && ist.status === 'handled'
        && (
          legacyNoEtaHandled
          || (completedIso && ist.forEtaIso === completedIso)
          || (hi?.eta_iso && ist.forEtaIso === hi.eta_iso)
          || (!completedIso && handledCoversReport)
        ),
      );

      if (isCompletedHandled) {
        emittedHandledForPane = true;
        handledAlerts.push({
          id: `handled:completed:${pane.paneKey}`,
          type: 'completed',
          severity: 'info',
          host: pane.host,
          paneKey: pane.paneKey,
          target: pane.target,
          taskName,
          title: '训练已完成',
          message: parsed.summary || '全部阶段已完成',
          etaIso: completedIso,
          minutesUntil: completedMinutesUntil,
          stageId: lastStage?.id || null,
          decisionOptions: [],
          gpuIndices: [...gpuIndices],
          handledAt: ist.updatedAt || nowIso,
          note: ist.note || '',
          createdAt: env.finishedAt || nowIso,
        });
      } else if (!isSnoozed) {
        alerts.push({
          id: `completed:${pane.paneKey}`,
          type: 'completed',
          severity: 'info',
          host: pane.host,
          paneKey: pane.paneKey,
          target: pane.target,
          taskName,
          title: '训练已完成',
          message: parsed.summary || '全部阶段已完成',
          etaIso: completedIso,
          minutesUntil: completedMinutesUntil,
          stageId: lastStage?.id || null,
          decisionOptions: [],
          gpuIndices: [...gpuIndices],
          createdAt: env.finishedAt || nowIso,
        });
      }
    }

    // 2d. Imminent / likely completion alerts for running tasks (never duplicate when already all-completed)
    if (!allCompleted && parsed.status === 'running' && parsed.overall_eta_iso) {
      const etaMs = Date.parse(parsed.overall_eta_iso);
      if (!Number.isNaN(etaMs)) {
        const minutesUntil = Math.round(((etaMs - nowMs) / 60000) * 10) / 10;
        if (minutesUntil <= leadMinutes && minutesUntil >= -60) {
          const isCompletionHandled = Boolean(
            ist
            && ist.status === 'handled'
            && (
              legacyNoEtaHandled
              || ist.forEtaIso === parsed.overall_eta_iso
              || (hi?.eta_iso && ist.forEtaIso === hi.eta_iso)
            ),
          );
          if (isCompletionHandled) {
            if (!emittedHandledForPane) {
              emittedHandledForPane = true;
              handledAlerts.push({
                id: `handled:completion:${pane.paneKey}:${parsed.overall_eta_iso}`,
                type: 'completion',
                severity: 'info',
                host: pane.host,
                paneKey: pane.paneKey,
                target: pane.target,
                taskName,
                title: '训练即将完成',
                message: parsed.summary || `预计完成时间 ${parsed.overall_eta_iso}`,
                etaIso: parsed.overall_eta_iso,
                minutesUntil,
                stageId: null,
                decisionOptions: [],
                gpuIndices: [...gpuIndices],
                handledAt: ist.updatedAt || nowIso,
                note: ist.note || '',
                createdAt: env.finishedAt || nowIso,
              });
            }
          } else if (!isSnoozed) {
            const likelyDone = boundGpusAllIdleNoProcs && minutesUntil <= 30;
            alerts.push({
              id: `completion:${pane.paneKey}:${parsed.overall_eta_iso}`,
              type: 'completion',
              severity: likelyDone ? 'info' : (minutesUntil <= 15 ? 'warning' : 'info'),
              host: pane.host,
              paneKey: pane.paneKey,
              target: pane.target,
              taskName,
              title: likelyDone ? '训练可能已完成' : (minutesUntil <= 0 ? '预计已完成' : '训练即将完成'),
              message: likelyDone
                ? `绑定 GPU [${gpuIndices.join(', ')}] 已空闲且接近/到达预计时间，后台将自动影子同步完成状态`
                : (parsed.summary || `预计完成时间 ${parsed.overall_eta_iso}`),
              etaIso: parsed.overall_eta_iso,
              minutesUntil,
              stageId: null,
              decisionOptions: [],
              gpuIndices: [...gpuIndices],
              createdAt: env.finishedAt || nowIso,
            });
          }
        }
      }
    }
  }

  // Sort active alerts: task_failed -> host_down -> intervention/completion by soonest ETA -> completed by most recent
  const typeGroup = (type) => {
    if (type === 'task_failed') return 0;
    if (type === 'host_down') return 1;
    if (type === 'completed') return 3;
    return 2;
  };

  alerts.sort((a, b) => {
    const ga = typeGroup(a.type);
    const gb = typeGroup(b.type);
    if (ga !== gb) return ga - gb;
    if (ga === 2) {
      const ma = a.minutesUntil === null ? 0 : a.minutesUntil;
      const mb = b.minutesUntil === null ? 0 : b.minutesUntil;
      if (ma !== mb) return ma - mb;
      if (a.type !== b.type) return a.type === 'intervention' ? -1 : 1;
    }
    if (ga === 3) {
      const ta = a.etaIso ? Date.parse(a.etaIso) : 0;
      const tb = b.etaIso ? Date.parse(b.etaIso) : 0;
      if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return tb - ta;
    }
    return a.id.localeCompare(b.id);
  });

  // Sort handled alerts: most recently handled first
  handledAlerts.sort((a, b) => {
    const ta = a.handledAt ? Date.parse(a.handledAt) : 0;
    const tb = b.handledAt ? Date.parse(b.handledAt) : 0;
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return tb - ta;
    if (a.type !== b.type) return a.type === 'intervention' ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  return { alerts, handledAlerts };
}

export function computeAlerts(opts = {}) {
  return computeAlertBuckets(opts).alerts;
}

export function computeHandledAlerts(arg1 = {}, arg2, arg3) {
  if (arg1 && typeof arg1 === 'object' && ('config' in arg1 || 'telemetry' in arg1)) {
    return computeAlertBuckets(arg1).handledAlerts;
  }
  return computeAlertBuckets({
    config: arg2,
    telemetry: arg1?.telemetry || {},
    reports: arg1?.reports || {},
    interventionStates: arg1?.interventionStates || {},
    nowMs: arg3 ?? Date.now(),
  }).handledAlerts;
}

function sendJson(res, statusCode, payload, opts = {}) {
  sendCompressedJson(res.req, res, statusCode, payload, opts);
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  const limitBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MAX_JSON_BODY_BYTES;
  return new Promise((resolve, reject) => {
    const declaredLength = Number(req.headers?.['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > limitBytes) {
      req.resume();
      reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
      return;
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limitBytes) {
        settled = true;
        chunks.length = 0;
        req.resume();
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('JSON body must be an object'), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function normalizeReportMeta(rawMeta) {
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) {
    return null;
  }
  return structuredClone(rawMeta);
}

function buildGpuContext(gpus) {
  if (!Array.isArray(gpus)) return [];
  return gpus.map((g) => ({
    index: g.index,
    name: g.name ?? '',
    utilPct: g.utilPct ?? 0,
    memUsedMiB: g.memUsedMiB ?? 0,
    memTotalMiB: g.memTotalMiB ?? 0,
    tempC: g.tempC ?? null,
    powerW: g.powerW ?? null,
    powerLimitW: g.powerLimitW ?? null,
    processes: Array.isArray(g.processes)
      ? g.processes.map((p) => ({
          pid: p.pid ?? null,
          user: p.user ?? '',
          memMiB: p.memMiB ?? 0,
          etime: p.etime ?? '',
          cmd: p.cmd ?? '',
        }))
      : [],
  }));
}

function isTelemetryStale(hostTel, nowMs, pollIntervalSec) {
  if (!hostTel || !hostTel.collectedAt) return true;
  const collectedMs = Date.parse(hostTel.collectedAt);
  if (Number.isNaN(collectedMs)) return true;
  const maxAgeMs = Math.max(30, Number(pollIntervalSec || 15) * 2) * 1000;
  return nowMs - collectedMs > maxAgeMs;
}

function extractParsedReportFromResult(res, fallbackIso) {
  if (res?.parsed && typeof res.parsed === 'object' && !Array.isArray(res.parsed)) {
    if (
      res.parsed.schema_version === 1
      || res.parsed.status !== undefined
      || res.parsed.task_name !== undefined
      || Array.isArray(res.parsed.stages)
    ) {
      return res.parsed;
    }
    if (res.parsed.report && typeof res.parsed.report === 'object') {
      return res.parsed.report;
    }
  }
  if (typeof res?.rawText === 'string' && res.rawText.trim()) {
    const parsed = parseAiReport(res.rawText, fallbackIso);
    if (parsed.ok) return parsed.report;
  }
  return null;
}

export function createAppServer(opts = {}) {
  const store = opts.store || createStore({
    dataDir: opts.dataDir,
    sshConfigPath: opts.sshConfigPath,
  });

  const publicDir = path.resolve(opts.publicDir || DEFAULT_PUBLIC_DIR);
  const startBackgroundLoops = opts.startBackgroundLoops !== false;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => new Date();

  const collectors = {
    collectHostTelemetry: opts.collectors?.collectHostTelemetry || collectHostTelemetry,
    ensureSshControlDir: opts.collectors?.ensureSshControlDir || ensureSshControlDir,
  };

  const queriers = {
    queryPaneLive: opts.queriers?.queryPaneLive || queryPaneLive,
    queryPaneReadOnly: opts.queriers?.queryPaneReadOnly || queryPaneReadOnly,
  };

  const siteAssistant = opts.siteAssistant || createSiteAssistant({
    workspaceDir: opts.workspaceDir || PROJECT_ROOT,
  });

  const siteTerminal = opts.siteTerminal || createSiteTerminal({
    workspaceDir: opts.workspaceDir || PROJECT_ROOT,
    getSavedConversationId: () => store.getTerminalConversationId(),
    onConversationIdDetected: (id) => {
      const cleanId = id !== undefined && id !== null ? String(id).trim() || null : null;
      if (cleanId && cleanId !== store.getTerminalConversationId()) {
        store.setTerminalConversationId(cleanId);
      }
    },
  });

  // Ensure SSH ControlMaster directory has strict 0700 permissions
  try {
    collectors.ensureSshControlDir(store.sshCtlDir);
  } catch {
    // Store already created ssh_ctl with 0700
  }

  const startedAtMs = Date.now();
  const bootId = crypto.randomBytes(4).toString('hex');
  const MAX_DELTA_HISTORY = 120;
  let stateRev = 1;
  const deltaHistory = []; // Array<{ rev, baseRev, now, patch, hint }>
  const stateResponseCache = { full: null, compact: null }; // { rev, entry }
  const staticAssets = createStaticAssetServer({ publicDir, mimeTypes: MIME_TYPES });

  const telemetry = {}; // { [host]: HostTelemetry }
  const queryStatus = {}; // { [paneKey]: { state, mode, step, startedAt, updatedAt } }
  const activeQueries = new Map(); // paneKey -> Promise
  const activeTelemetryPolls = new Map(); // host -> Promise
  const sseClients = new Set(); // Set<{ writer, mode: 'delta' | 'legacy' }>

  // Event-driven auto Shadow Fork state (in-memory debounce + ETA/overdue/initializing/timer/GPU-active tracking)
  const GPU_IDLE_DEBOUNCE_POLLS = 2;
  const GPU_IDLE_AUTO_COOLDOWN_MS = 5 * 60_000;
  const GPU_ACTIVE_RECHECK_MS = Number.isFinite(Number(opts.gpuActiveRecheckMs)) && Number(opts.gpuActiveRecheckMs) > 0
    ? Number(opts.gpuActiveRecheckMs)
    : 2 * 60_000;
  const GPU_ACTIVE_COOLDOWN_MS = Number.isFinite(Number(opts.gpuActiveCooldownMs)) && Number(opts.gpuActiveCooldownMs) > 0
    ? Number(opts.gpuActiveCooldownMs)
    : 5 * 60_000;
  const ETA_REACHED_GRACE_MS = 60_000;
  const OVERDUE_RECHECK_MS = Number.isFinite(Number(opts.overdueRecheckMs)) && Number(opts.overdueRecheckMs) > 0
    ? Number(opts.overdueRecheckMs)
    : 15 * 60_000;
  const OVERDUE_COOLDOWN_MS = Number.isFinite(Number(opts.overdueCooldownMs)) && Number(opts.overdueCooldownMs) > 0
    ? Number(opts.overdueCooldownMs)
    : 15 * 60_000;
  const INIT_RECHECK_MS = Number.isFinite(Number(opts.initRecheckMs)) && Number(opts.initRecheckMs) > 0
    ? Number(opts.initRecheckMs)
    : 5 * 60_000;
  const INIT_COOLDOWN_MS = Number.isFinite(Number(opts.initCooldownMs)) && Number(opts.initCooldownMs) > 0
    ? Number(opts.initCooldownMs)
    : 15 * 60_000;
  const gpuIdleTracker = new Map(); // paneKey -> { sawBusy, consecutiveIdlePolls, lastObservedTelRef, lastObservedCollectedAt, lastAutoTriggeredAtMs }
  const gpuActiveTracker = new Map(); // paneKey -> { sawIdleForReportAt, lastObservedTelRef, lastObservedCollectedAt, lastAutoTriggeredAtMs }
  const etaTriggeredMap = new Map(); // paneKey -> Set<string>
  const overdueTriggeredAtMap = new Map(); // paneKey -> number (last trigger ms)
  const initTriggeredAtMap = new Map(); // paneKey -> number (last trigger ms)

  // Built-in Webpage Manager AI live runtime state
  const assistantRunState = {
    active: false,
    sessionId: null,
    startedAt: null,
    statusText: '',
    liveText: '',
    toolSteps: [],
    conversationId: null,
  };
  let activeAssistantPromise = null;

  let lastAlertIds = new Set();
  let lastAlertsSignature = '';
  let telemetryTimer = null;
  let autoQueryTimer = null;
  let alertTimer = null;
  let sseHeartbeatTimer = null;
  let closed = false;

  function getNowIso() {
    return formatLocalIso(nowFn());
  }

  function getAlertBuckets() {
    const config = store.getConfig();
    const state = store.getState();
    return computeAlertBuckets({
      config,
      telemetry,
      reports: state.reports,
      interventionStates: state.interventionStates,
      nowMs: nowFn().getTime(),
    });
  }

  function getAlerts() {
    return getAlertBuckets().alerts;
  }

  function buildAssistantSnapshot() {
    const saved = store.getAssistantState();
    return {
      activeSessionId: saved.activeSessionId,
      autoResume: saved.autoResume,
      terminalConversationId: saved.terminalConversationId ?? null,
      sessions: saved.sessions,
      running: {
        active: assistantRunState.active,
        sessionId: assistantRunState.sessionId,
        startedAt: assistantRunState.startedAt,
        statusText: assistantRunState.statusText,
        liveText: assistantRunState.liveText,
        toolSteps: structuredClone(assistantRunState.toolSteps),
      },
    };
  }

  function stabilizeAlertsForCompact(prevList, nextList) {
    if (!Array.isArray(prevList) || prevList.length === 0 || !Array.isArray(nextList)) {
      return nextList;
    }
    const prevById = new Map(prevList.map((a) => [a.id, a]));
    return nextList.map((alert) => {
      const prev = prevById.get(alert.id);
      if (!prev) return alert;
      // Compare all semantically meaningful alert fields, ignoring minutesUntil clock drift
      const prevSansMin = { ...prev, minutesUntil: null };
      const nextSansMin = { ...alert, minutesUntil: null };
      if (deepEqual(prevSansMin, nextSansMin)) {
        return { ...alert, minutesUntil: prev.minutesUntil };
      }
      return alert;
    });
  }

  function buildCompactTelemetry(config, prevCompactTelemetry) {
    const pinnedKeys = new Set((config?.pinnedPanes || []).map((p) => p.paneKey));
    const pinnedHostTargets = new Set((config?.pinnedPanes || []).map((p) => `${p.host}::${p.target}`));
    const out = {};

    for (const [host, rawTel] of Object.entries(telemetry)) {
      if (!rawTel || typeof rawTel !== 'object') continue;
      const prevHost = prevCompactTelemetry?.[host] || null;
      const prevCollectedMs = prevHost?.collectedAt ? Date.parse(prevHost.collectedAt) : Number.NaN;
      const nextCollectedMs = rawTel.collectedAt ? Date.parse(rawTel.collectedAt) : Number.NaN;
      const deltaSec = (Number.isFinite(prevCollectedMs) && Number.isFinite(nextCollectedMs))
        ? Math.round((nextCollectedMs - prevCollectedMs) / 1000)
        : 0;
      const canPredictEtime = Number.isFinite(prevCollectedMs)
        && Number.isFinite(nextCollectedMs)
        && deltaSec >= 0
        && deltaSec <= 3600;

      const prevGpuByIndex = new Map(
        Array.isArray(prevHost?.gpus) ? prevHost.gpus.map((g) => [g.index, g]) : [],
      );

      const compactGpus = Array.isArray(rawTel.gpus)
        ? rawTel.gpus.map((g) => {
            const prevGpu = prevGpuByIndex.get(g.index);
            const prevProcByPid = new Map(
              Array.isArray(prevGpu?.processes)
                ? prevGpu.processes.map((p) => [String(p.pid), p])
                : [],
            );
            const compactProcs = Array.isArray(g.processes)
              ? g.processes.map((p) => {
                  let etime = p.etime ?? '';
                  if (canPredictEtime && typeof etime === 'string') {
                    const prevP = prevProcByPid.get(String(p.pid));
                    if (
                      prevP
                      && prevP.type === p.type
                      && prevP.user === p.user
                      && prevP.memMiB === p.memMiB
                      && prevP.cmd === p.cmd
                      && typeof prevP.etime === 'string'
                    ) {
                      const prevSec = parseEtimeSeconds(prevP.etime);
                      const nextSec = parseEtimeSeconds(etime);
                      if (prevSec !== null && nextSec !== null) {
                        const predictedSec = prevSec + deltaSec;
                        // Within +-5s of client-predicted etime: preserve prevP.etime during diffing
                        // so 0 bytes are emitted, then advance both server & client identically.
                        if (Math.abs(nextSec - predictedSec) <= 5) {
                          etime = prevP.etime;
                        }
                      }
                    }
                  }
                  return {
                    pid: p.pid ?? null,
                    type: p.type ?? 'C',
                    user: p.user ?? '',
                    memMiB: p.memMiB ?? 0,
                    etime,
                    cmd: p.cmd ?? '',
                  };
                })
              : [];

            return {
              index: g.index,
              name: g.name ?? '',
              utilPct: g.utilPct ?? 0,
              memUsedMiB: g.memUsedMiB ?? 0,
              memTotalMiB: g.memTotalMiB ?? 0,
              tempC: g.tempC ?? null,
              powerW: Number.isFinite(g.powerW) ? Math.round(g.powerW) : (g.powerW ?? null),
              powerLimitW: g.powerLimitW ?? null,
              processes: compactProcs,
            };
          })
        : [];

      const rawPanes = Array.isArray(rawTel.panes) ? rawTel.panes : [];
      const compactPanes = rawPanes
        .filter((p) => p && (pinnedKeys.has(p.paneKey) || pinnedHostTargets.has(`${host}::${p.target}`)))
        .map((p) => {
          const { previewLines: _omitted, ...rest } = p;
          return structuredClone(rest);
        });

      out[host] = {
        host: rawTel.host || host,
        reachable: Boolean(rawTel.reachable),
        error: rawTel.error ?? null,
        collectedAt: rawTel.collectedAt ?? null,
        latencyMs: rawTel.latencyMs ?? 0,
        disks: Array.isArray(rawTel.disks) ? structuredClone(rawTel.disks) : [],
        gpus: compactGpus,
        paneCount: rawPanes.length,
        panes: compactPanes,
      };
    }

    return out;
  }

  function buildCompactReports(rawReports) {
    const out = {};
    for (const [pk, env] of Object.entries(rawReports || {})) {
      if (!env || typeof env !== 'object') continue;
      const { rawText, ...rest } = env;
      out[pk] = {
        ...structuredClone(rest),
        hasRawText: Boolean(typeof rawText === 'string' && rawText.length > 0),
      };
    }
    return out;
  }

  function buildCompactQueryStatus() {
    const out = {};
    for (const [pk, qs] of Object.entries(queryStatus)) {
      if (!qs || typeof qs !== 'object') continue;
      if (qs.state === 'running') {
        out[pk] = structuredClone(qs);
      } else {
        const { trace: _omitted, ...rest } = qs;
        out[pk] = structuredClone(rest);
      }
    }
    return out;
  }

  function buildCompactStateCandidate(prevCompact) {
    const config = store.getConfig();
    const state = store.getState();
    const { alerts: rawAlerts, handledAlerts: rawHandled } = computeAlertBuckets({
      config,
      telemetry,
      reports: state.reports,
      interventionStates: state.interventionStates,
      nowMs: nowFn().getTime(),
    });
    const alerts = prevCompact
      ? stabilizeAlertsForCompact(prevCompact.alerts, rawAlerts)
      : rawAlerts;
    const handledAlerts = prevCompact
      ? stabilizeAlertsForCompact(prevCompact.handledAlerts, rawHandled)
      : rawHandled;

    return {
      rev: stateRev,
      bootId,
      now: getNowIso(),
      config,
      sshConfigHosts: store.getSshConfigHosts(),
      telemetry: buildCompactTelemetry(config, prevCompact?.telemetry),
      reports: buildCompactReports(state.reports),
      queryStatus: buildCompactQueryStatus(),
      interventionStates: state.interventionStates,
      alerts,
      handledAlerts,
      assistant: buildAssistantSnapshot(),
    };
  }

  let lastCompactSnapshot = buildCompactStateCandidate(null);

  function invalidateStateCache() {
    stateResponseCache.full = null;
    stateResponseCache.compact = null;
  }

  function buildFullState() {
    const config = store.getConfig();
    const state = store.getState();
    const { alerts, handledAlerts } = computeAlertBuckets({
      config,
      telemetry,
      reports: state.reports,
      interventionStates: state.interventionStates,
      nowMs: nowFn().getTime(),
    });
    return {
      rev: stateRev,
      bootId,
      now: getNowIso(),
      config,
      sshConfigHosts: store.getSshConfigHosts(),
      telemetry: structuredClone(telemetry),
      reports: state.reports,
      queryStatus: structuredClone(queryStatus),
      interventionStates: state.interventionStates,
      alerts,
      handledAlerts,
      assistant: buildAssistantSnapshot(),
    };
  }

  function getCachedStateResponse(view) {
    syncTimeSensitiveState();
    const key = view === 'compact' ? 'compact' : 'full';
    const cached = stateResponseCache[key];
    if (cached && cached.rev === stateRev) {
      return cached.entry;
    }
    const payload = key === 'compact' ? lastCompactSnapshot : buildFullState();
    const etag = `"${key}-${bootId}-${stateRev}"`;
    const entry = buildCompressedEntry(Buffer.from(JSON.stringify(payload), 'utf8'), {
      etag,
      brQuality: 4,
      gzipLevel: 5,
    });
    stateResponseCache[key] = { rev: stateRev, entry };
    return entry;
  }

  function dropSseClient(client) {
    sseClients.delete(client);
    client.writer.close();
  }

  function sendSseEvent(client, eventName, data) {
    if (!client.writer.sendEvent(eventName, data)) {
      dropSseClient(client);
    }
  }

  function broadcastLegacy(eventName, data) {
    if (sseClients.size === 0) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of Array.from(sseClients)) {
      if (client.mode !== 'legacy') continue;
      if (!client.writer.write(payload)) {
        dropSseClient(client);
      }
    }
  }

  function broadcastDelta(eventName, data) {
    if (sseClients.size === 0) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of Array.from(sseClients)) {
      if (client.mode !== 'delta') continue;
      if (!client.writer.write(payload)) {
        dropSseClient(client);
      }
    }
  }

  function commitStateChange({ hint = null, broadcast = true } = {}) {
    const prevCompact = lastCompactSnapshot;
    const candidate = buildCompactStateCandidate(prevCompact);
    const patch = computeStatePatch(prevCompact, candidate, {
      ignoreTopKeys: ['rev', 'bootId', 'now'],
    });
    if (patch === NO_CHANGE) {
      return { changed: false, rev: stateRev, patch: null };
    }

    const baseRev = stateRev;
    stateRev += 1;
    const nowIso = candidate.now;

    // Apply the exact same patch + etime clock advancement onto server snapshot
    // so server and delta clients remain bit-for-bit synchronized.
    const nextSnapshot = applyStatePatch(prevCompact, patch);
    if (patch.telemetry) {
      nextSnapshot.telemetry = advanceUnchangedTelemetryEtimes(
        prevCompact.telemetry,
        nextSnapshot.telemetry,
        patch.telemetry,
      );
    }
    nextSnapshot.rev = stateRev;
    nextSnapshot.bootId = bootId;
    nextSnapshot.now = nowIso;
    lastCompactSnapshot = nextSnapshot;
    invalidateStateCache();

    const record = {
      rev: stateRev,
      baseRev,
      bootId,
      now: nowIso,
      patch,
      ...(hint ? { hint } : {}),
    };
    deltaHistory.push(record);
    if (deltaHistory.length > MAX_DELTA_HISTORY) {
      deltaHistory.splice(0, deltaHistory.length - MAX_DELTA_HISTORY);
    }

    if (broadcast) {
      broadcastDelta('state_delta', record);
    }

    return { changed: true, rev: stateRev, baseRev, record };
  }

  function syncTimeSensitiveState() {
    // Re-evaluate time-based alerts (e.g. snooze expiration, ETA entering lead window)
    const { alerts, handledAlerts } = getAlertBuckets();
    const prevAlerts = lastCompactSnapshot?.alerts || [];
    const prevHandled = lastCompactSnapshot?.handledAlerts || [];
    const nextAlerts = stabilizeAlertsForCompact(prevAlerts, alerts);
    const nextHandled = stabilizeAlertsForCompact(prevHandled, handledAlerts);
    if (!deepEqual(prevAlerts, nextAlerts) || !deepEqual(prevHandled, nextHandled)) {
      commitStateChange({ hint: { type: 'alert' }, broadcast: true });
    }
  }

  function getDeltaSliceSince(sinceRev) {
    if (!Number.isInteger(sinceRev) || sinceRev < 0) return null;
    if (sinceRev === stateRev) return [];
    if (sinceRev > stateRev || deltaHistory.length === 0) return null;
    const oldestBaseRev = deltaHistory[0].baseRev;
    if (sinceRev < oldestBaseRev) return null;
    const slice = deltaHistory.filter((entry) => entry.rev > sinceRev);
    if (slice.length === 0 || slice[0].baseRev !== sinceRev || slice[slice.length - 1].rev !== stateRev) {
      return null;
    }
    return slice;
  }

  function evaluateAndBroadcastAlerts(forceEmit = false, { emitDelta = true } = {}) {
    const { alerts, handledAlerts } = getAlertBuckets();
    const sig = JSON.stringify([
      alerts.map((a) => [a.id, a.severity, a.title]),
      handledAlerts.map((a) => [a.id, a.handledAt]),
    ]);
    const newAlerts = alerts.filter((a) => !lastAlertIds.has(a.id));
    lastAlertIds = new Set(alerts.map((a) => a.id));

    if (forceEmit || sig !== lastAlertsSignature || newAlerts.length > 0) {
      lastAlertsSignature = sig;
      broadcastLegacy('alert', { alerts, handledAlerts, newAlerts });
      if (emitDelta) {
        commitStateChange({ hint: { type: 'alert' } });
      }
    }
    return { alerts, handledAlerts };
  }

  function observeHostGpuIdle(filterHost) {
    const config = store.getConfig();
    const state = store.getState();

    for (const pane of config.pinnedPanes) {
      if (filterHost && pane.host !== filterHost) continue;

      let entry = gpuIdleTracker.get(pane.paneKey);
      if (!entry) {
        entry = {
          sawBusy: false,
          consecutiveIdlePolls: 0,
          lastObservedTelRef: null,
          lastObservedCollectedAt: null,
          lastAutoTriggeredAtMs: 0,
        };
        gpuIdleTracker.set(pane.paneKey, entry);
      }

      let activeEntry = gpuActiveTracker.get(pane.paneKey);
      if (!activeEntry) {
        activeEntry = {
          sawIdleForReportAt: null,
          lastObservedTelRef: null,
          lastObservedCollectedAt: null,
          lastAutoTriggeredAtMs: 0,
        };
        gpuActiveTracker.set(pane.paneKey, activeEntry);
      }

      const env = state.reports[pane.paneKey];
      const parsed = env?.parsed;
      const gpuIndices = Array.isArray(parsed?.gpu_indices) && parsed.gpu_indices.length > 0
        ? parsed.gpu_indices
        : (Array.isArray(pane.gpuHints) ? pane.gpuHints : []);

      if (!parsed || gpuIndices.length === 0) {
        entry.consecutiveIdlePolls = 0;
        activeEntry.sawIdleForReportAt = null;
        continue;
      }

      if (parsed.status !== 'running') {
        entry.consecutiveIdlePolls = 0;
        if (isReportAllCompleted(parsed)) {
          activeEntry.sawIdleForReportAt = null;
          continue;
        }
      } else {
        activeEntry.sawIdleForReportAt = null;
      }

      const hostTel = telemetry[pane.host];
      if (!hostTel || hostTel.reachable !== true || !Array.isArray(hostTel.gpus) || hostTel.gpus.length === 0) {
        continue;
      }

      const boundGpus = gpuIndices
        .map((idx) => hostTel.gpus.find((g) => Number(g.index) === Number(idx)))
        .filter(Boolean);
      if (boundGpus.length === 0) continue;

      if (parsed.status === 'running') {
        // Avoid double-counting the exact same telemetry poll snapshot
        if (
          hostTel === entry.lastObservedTelRef
          && hostTel.collectedAt === entry.lastObservedCollectedAt
        ) {
          continue;
        }
        entry.lastObservedTelRef = hostTel;
        entry.lastObservedCollectedAt = hostTel.collectedAt ?? null;

        const allIdle = boundGpus.every((g) => Number(g.utilPct) < 5 && Number(g.memUsedMiB) < 1500);
        if (allIdle) {
          entry.consecutiveIdlePolls += 1;
        } else {
          entry.sawBusy = true;
          entry.consecutiveIdlePolls = 0;
        }
        continue;
      }

      // Non-running incomplete task: track when bound GPUs are observed idle so an idle -> active transition triggers immediately
      if (
        hostTel === activeEntry.lastObservedTelRef
        && hostTel.collectedAt === activeEntry.lastObservedCollectedAt
      ) {
        continue;
      }
      activeEntry.lastObservedTelRef = hostTel;
      activeEntry.lastObservedCollectedAt = hostTel.collectedAt ?? null;

      const allIdle = boundGpus.every((g) => Number(g.utilPct) < 5 && Number(g.memUsedMiB) < 1500);
      if (allIdle) {
        const reportStamp = env?.finishedAt || env?.startedAt || parsed.reported_at || 'seen';
        activeEntry.sawIdleForReportAt = reportStamp;
      }
    }
  }

  async function refreshHostTelemetry(host, { triggerEventDriven = true } = {}) {
    const cleanHost = String(host ?? '').trim();
    if (!cleanHost) return null;
    if (activeTelemetryPolls.has(cleanHost)) {
      return activeTelemetryPolls.get(cleanHost);
    }

    const promise = (async () => {
      try {
        const result = await collectors.collectHostTelemetry(cleanHost, {
          controlDir: store.sshCtlDir,
        });
        telemetry[cleanHost] = result;
      } catch (err) {
        telemetry[cleanHost] = {
          host: cleanHost,
          reachable: false,
          error: err?.message || String(err),
          collectedAt: getNowIso(),
          latencyMs: 0,
          disks: [],
          gpus: [],
          panes: [],
        };
      } finally {
        activeTelemetryPolls.delete(cleanHost);
      }

      observeHostGpuIdle(cleanHost);

      const { alerts, handledAlerts } = getAlertBuckets();
      broadcastLegacy('telemetry', {
        host: cleanHost,
        telemetry: telemetry[cleanHost],
        alerts,
        handledAlerts,
      });
      evaluateAndBroadcastAlerts(false, { emitDelta: false });
      commitStateChange({ hint: { type: 'telemetry', host: cleanHost } });

      if (triggerEventDriven && startBackgroundLoops && !closed) {
        checkEventDrivenQueries({ host: cleanHost, skipObserve: true }).catch(() => {});
      }

      return telemetry[cleanHost];
    })();

    activeTelemetryPolls.set(cleanHost, promise);
    return promise;
  }

  async function refreshAllTelemetry() {
    const config = store.getConfig();
    const enabledHosts = config.servers
      .filter((s) => s.enabled !== false)
      .map((s) => s.host);

    await Promise.allSettled(enabledHosts.map((h) => refreshHostTelemetry(h)));
    return structuredClone(telemetry);
  }

  function updateQueryStatus(paneKey, next) {
    const prev = queryStatus[paneKey];
    const trace = Array.isArray(next.trace)
      ? structuredClone(next.trace)
      : (Array.isArray(prev?.trace) ? prev.trace : []);
    queryStatus[paneKey] = {
      state: next.state,
      mode: next.mode ?? null,
      step: String(next.step ?? ''),
      trace,
      startedAt: next.startedAt ?? null,
      updatedAt: getNowIso(),
    };
    broadcastLegacy('query_progress', {
      paneKey,
      queryStatus: structuredClone(queryStatus[paneKey]),
    });
    commitStateChange({ hint: { type: 'query_progress', paneKey } });
  }

  function runPaneQuery({ paneKey, mode = 'readonly', customPrompt, initialStep }) {
    const parsedKey = parsePaneKey(paneKey);
    const initialPinned = store.getConfig().pinnedPanes.find((p) => p.paneKey === paneKey);
    const host = initialPinned?.host || parsedKey.host;
    const target = initialPinned?.target || parsedKey.target;
    const startMs = Date.now();
    const startedAt = getNowIso();

    const task = (async () => {
      updateQueryStatus(paneKey, {
        state: 'running',
        mode,
        step: initialStep || (mode === 'readonly' ? '准备影子分析...' : '准备直问主 AI...'),
        trace: [],
        startedAt,
      });

      try {
        const config = store.getConfig();
        const pinnedEntry = config.pinnedPanes.find((p) => p.paneKey === paneKey) || initialPinned || null;
        // Ensure we have fresh telemetry for this host so tmuxPaneId/conversationId/live GPU processes are up to date
        let hostTel = telemetry[host];
        let livePane = hostTel?.panes?.find(
          (p) => p.paneKey === paneKey || p.target === target,
        );
        if (
          !hostTel
          || !livePane
          || !hostTel.reachable
          || !Array.isArray(hostTel.gpus)
          || isTelemetryStale(hostTel, nowFn().getTime(), config.pollIntervalSec)
        ) {
          updateQueryStatus(paneKey, {
            state: 'running',
            mode,
            step: `正在获取 ${host} 最新窗格与 GPU 进程...`,
            startedAt,
          });
          hostTel = await refreshHostTelemetry(host, { triggerEventDriven: false });
          livePane = hostTel?.panes?.find(
            (p) => p.paneKey === paneKey || p.target === target,
          );
        }

        let promptText = renderPrompt(
          customPrompt && String(customPrompt).trim() ? customPrompt : config.promptTemplate,
          {
            CURRENT_TIME_ISO: getNowIso(),
            HOST: host,
            TARGET: target,
          },
        );
        if (mode === 'live' && pinnedEntry?.taskScope) {
          promptText = `${promptText}\n【当前仅汇报此单个子任务】${pinnedEntry.taskScope}`;
        }

        const onProgress = (update) => {
          const isObj = update && typeof update === 'object';
          const stepText = typeof update === 'string'
            ? update
            : (isObj ? (update.step || update.message || '处理中...') : '处理中...');
          updateQueryStatus(paneKey, {
            state: 'running',
            mode,
            step: stepText,
            ...(isObj && Array.isArray(update.trace) ? { trace: update.trace } : {}),
            startedAt,
          });
        };

        const queryArgs = {
          host,
          target,
          tmuxPaneId: livePane?.tmuxPaneId || null,
          agentType: livePane?.agentType || 'unknown',
          conversationId: livePane?.conversationId || null,
          appDataDir: livePane?.appDataDir || null,
          gpuContext: buildGpuContext(hostTel?.gpus),
          promptText,
          taskLabel: pinnedEntry?.label || '',
          taskScope: pinnedEntry?.taskScope || '',
          gpuHints: Array.isArray(pinnedEntry?.gpuHints) ? pinnedEntry.gpuHints : [],
          trainTarget: pinnedEntry?.trainTarget || '',
          controlDir: store.sshCtlDir,
          onProgress,
        };

        const res = mode === 'readonly'
          ? await queriers.queryPaneReadOnly(queryArgs)
          : await queriers.queryPaneLive(queryArgs);

        const finishedAt = res?.finishedAt || getNowIso();
        const durationMs = typeof res?.durationMs === 'number'
          ? res.durationMs
          : Math.max(0, Date.now() - startMs);
        const parsedReport = extractParsedReportFromResult(res, finishedAt);
        const ok = Boolean(res?.ok && parsedReport);
        const prev = store.getReport(paneKey);
        const nextMeta = normalizeReportMeta(res?.meta);
        if (nextMeta && !Array.isArray(nextMeta.trace) && Array.isArray(queryStatus[paneKey]?.trace) && queryStatus[paneKey].trace.length > 0) {
          nextMeta.trace = structuredClone(queryStatus[paneKey].trace);
        }

        const envelope = {
          paneKey,
          host,
          target,
          ok,
          mode,
          parsed: ok ? parsedReport : (prev?.parsed ?? null),
          meta: ok ? nextMeta : (nextMeta ?? prev?.meta ?? null),
          rawText: typeof res?.rawText === 'string' ? res.rawText : '',
          error: ok ? null : (res?.error || '未能从 AI 回复中解析出合法的训练状态 JSON'),
          startedAt: res?.startedAt || startedAt,
          finishedAt,
          durationMs,
        };

        store.setReport(paneKey, envelope);
        updateQueryStatus(paneKey, {
          state: 'idle',
          mode,
          step: ok ? '已完成' : `失败: ${envelope.error}`,
          ...(Array.isArray(envelope.meta?.trace) ? { trace: envelope.meta.trace } : {}),
          startedAt: envelope.startedAt,
        });

        const { alerts, handledAlerts } = evaluateAndBroadcastAlerts(false, { emitDelta: false });
        broadcastLegacy('report', {
          paneKey,
          report: envelope,
          queryStatus: structuredClone(queryStatus[paneKey]),
          alerts,
          handledAlerts,
        });
        commitStateChange({ hint: { type: 'report', paneKey, ok: envelope.ok } });

        return envelope;
      } catch (err) {
        const finishedAt = getNowIso();
        const durationMs = Math.max(0, Date.now() - startMs);
        const prev = store.getReport(paneKey);
        const envelope = {
          paneKey,
          host,
          target,
          ok: false,
          mode,
          parsed: prev?.parsed ?? null,
          meta: prev?.meta ?? null,
          rawText: '',
          error: err?.message || String(err),
          startedAt,
          finishedAt,
          durationMs,
        };
        store.setReport(paneKey, envelope);
        updateQueryStatus(paneKey, {
          state: 'idle',
          mode,
          step: `异常: ${envelope.error}`,
          startedAt,
        });

        const { alerts, handledAlerts } = evaluateAndBroadcastAlerts(false, { emitDelta: false });
        broadcastLegacy('report', {
          paneKey,
          report: envelope,
          queryStatus: { ...queryStatus[paneKey] },
          alerts,
          handledAlerts,
        });
        commitStateChange({ hint: { type: 'report', paneKey, ok: false } });

        return envelope;
      } finally {
        activeQueries.delete(paneKey);
      }
    })();

    activeQueries.set(paneKey, task);
    return task;
  }

  function scheduleQueryAll({ mode = 'readonly', host, customPrompt } = {}) {
    const config = store.getConfig();
    const candidates = config.pinnedPanes.filter(
      (p) => !host || p.host === host,
    );

    const queuedPanes = [];
    const skippedPaneKeys = [];

    for (const pane of candidates) {
      if (activeQueries.has(pane.paneKey)) {
        skippedPaneKeys.push(pane.paneKey);
        continue;
      }
      queuedPanes.push(pane);
    }

    const queuedPaneKeys = queuedPanes.map((p) => p.paneKey);

    if (mode === 'readonly') {
      // Launch ALL matched Shadow Fork panes concurrently (including same-host panes).
      // Each runPaneQuery() synchronously marks queryStatus[paneKey].state = 'running' and emits SSE query_progress
      // before scheduleQueryAll returns, so all cards light up simultaneously on click.
      const tasks = queuedPanes.map((pane) => runPaneQuery({
        paneKey: pane.paneKey,
        mode,
        customPrompt,
      }));
      const allPromise = Promise.allSettled(tasks).then((settled) =>
        settled
          .filter((item) => item.status === 'fulfilled')
          .map((item) => item.value),
      );
      allPromise.catch(() => {});
      return { queuedPaneKeys, skippedPaneKeys, promise: allPromise };
    }

    // Legacy live mode: parallel across hosts, sequential within each host to avoid tmux TUI contention
    const byHost = new Map();
    for (const pane of queuedPanes) {
      if (!byHost.has(pane.host)) byHost.set(pane.host, []);
      byHost.get(pane.host).push(pane);
    }

    const allPromise = Promise.all(
      Array.from(byHost.values()).map(async (hostPanes) => {
        const hostResults = [];
        for (const pane of hostPanes) {
          if (closed) break;
          if (activeQueries.has(pane.paneKey)) continue;
          const result = await runPaneQuery({
            paneKey: pane.paneKey,
            mode,
            customPrompt,
          });
          hostResults.push(result);
        }
        return hostResults;
      }),
    ).then((nested) => nested.flat());

    allPromise.catch(() => {});
    return { queuedPaneKeys, skippedPaneKeys, promise: allPromise };
  }

  function checkAutoQueries() {
    if (closed) return Promise.resolve([]);
    const config = store.getConfig();
    const state = store.getState();
    const nowMs = nowFn().getTime();

    const dueByHost = new Map();
    for (const pane of config.pinnedPanes) {
      if (!pane.autoQueryMinutes || pane.autoQueryMinutes <= 0) continue;
      if (activeQueries.has(pane.paneKey)) continue;

      const lastAuto = state.lastAutoQueryAt[pane.paneKey];
      const lastReport = state.reports[pane.paneKey]?.finishedAt;
      const lastIso = lastAuto || lastReport;
      const lastMs = lastIso ? Date.parse(lastIso) : 0;
      const elapsedMs = Number.isNaN(lastMs) ? Infinity : nowMs - lastMs;

      if (elapsedMs >= pane.autoQueryMinutes * 60000) {
        if (!dueByHost.has(pane.host)) dueByHost.set(pane.host, []);
        dueByHost.get(pane.host).push(pane);
      }
    }

    const runs = Array.from(dueByHost.values()).map(async (hostPanes) => {
      const results = [];
      for (const pane of hostPanes) {
        if (closed || activeQueries.has(pane.paneKey)) continue;
        store.setLastAutoQueryAt(pane.paneKey, getNowIso());
        const res = await runPaneQuery({ paneKey: pane.paneKey, mode: 'readonly' });
        results.push(res);
      }
      return results;
    });

    const combined = Promise.all(runs).then((nested) => nested.flat());
    combined.catch(() => {});
    return combined;
  }

  function checkEventDrivenQueries({ host: filterHost, skipObserve = false } = {}) {
    if (closed) return Promise.resolve({ triggered: [], results: [] });
    if (!skipObserve) {
      observeHostGpuIdle(filterHost);
    }

    const config = store.getConfig();
    const state = store.getState();
    const nowMs = nowFn().getTime();

    const dueByHost = new Map();
    const planned = [];

    for (const pane of config.pinnedPanes) {
      if (filterHost && pane.host !== filterHost) continue;
      if (activeQueries.has(pane.paneKey)) continue;

      const env = state.reports[pane.paneKey];
      const parsed = env?.parsed;
      if (!parsed || typeof parsed !== 'object') continue;

      const isRunning = parsed.status === 'running';
      const allCompleted = isReportAllCompleted(parsed);
      const stages = Array.isArray(parsed.stages) ? parsed.stages : [];
      const pendingStages = stages.filter((st) => st && st.status === 'pending');
      const hasPendingStages = pendingStages.length > 0;
      const hasPendingSchedule = pendingStages.some((st) => Boolean(st.start_iso || st.eta_iso));
      const hasTimerOrCron = Boolean(parsed.auto_supervision?.has_timer_or_cron);

      const gpuIndices = Array.isArray(parsed.gpu_indices) && parsed.gpu_indices.length > 0
        ? parsed.gpu_indices
        : (Array.isArray(pane.gpuHints) ? pane.gpuHints : []);
      const hostTel = telemetry[pane.host];
      const boundGpus = (
        gpuIndices.length > 0
        && hostTel
        && hostTel.reachable === true
        && Array.isArray(hostTel.gpus)
        && hostTel.gpus.length > 0
      )
        ? gpuIndices
            .map((idx) => hostTel.gpus.find((g) => Number(g.index) === Number(idx)))
            .filter(Boolean)
        : [];
      const hasActiveBoundGpu = boundGpus.some(
        (g) => Number(g.utilPct) >= 10 || Number(g.memUsedMiB) >= 2000,
      );

      // Skip truly all-completed tasks and static non-running tasks (e.g. idle/failed/paused or static waiting_human)
      if (!isRunning) {
        if (allCompleted) continue;
        const isQueued = parsed.status === 'queued';
        const isIncompleteWatchable = (
          parsed.status === 'waiting_human'
          || parsed.status === 'completed'
        ) && hasPendingStages && (hasTimerOrCron || hasPendingSchedule || hasActiveBoundGpu);
        if (!isQueued && !isIncompleteWatchable) continue;
      }

      const queriedAtIso = env.finishedAt || env.startedAt || parsed.reported_at;
      const queriedAtMs = queriedAtIso ? Date.parse(queriedAtIso) : Number.NaN;
      const elapsedSinceQueryMs = Number.isNaN(queriedAtMs) ? Infinity : (nowMs - queriedAtMs);

      let triggerInfo = null;

      if (isRunning) {
        const tracker = gpuIdleTracker.get(pane.paneKey);

        // Trigger A: Bound GPUs idle for 2 consecutive telemetry polls (debounced + 5m cooldown)
        if (
          gpuIndices.length > 0
          && tracker
          && tracker.consecutiveIdlePolls >= GPU_IDLE_DEBOUNCE_POLLS
          && (
            tracker.lastAutoTriggeredAtMs === 0
            || nowMs - tracker.lastAutoTriggeredAtMs >= GPU_IDLE_AUTO_COOLDOWN_MS
          )
        ) {
          const noProcs = boundGpus.length > 0
            && boundGpus.every((g) => !Array.isArray(g.processes) || g.processes.length === 0);
          const overallEtaMs = parsed.overall_eta_iso ? Date.parse(parsed.overall_eta_iso) : Number.NaN;
          const nearOrPastEta = !Number.isNaN(overallEtaMs) && (overallEtaMs - nowMs) <= 30 * 60_000;

          tracker.lastAutoTriggeredAtMs = nowMs;
          tracker.consecutiveIdlePolls = 0;

          triggerInfo = {
            pane,
            trigger: 'gpu_idle',
            etaIso: parsed.overall_eta_iso || null,
            initialStep: nearOrPastEta && noProcs
              ? '检测到绑定 GPU 已空闲且临近/到达预计时间，自动影子分析确认完成状态...'
              : '检测到绑定 GPU 连续空闲，自动影子分析同步最新阶段状态...',
          };
        }

        // Trigger B: ETA reached (immediate +60s first trigger when queriedAt < etaMs, one-shot per exact etaIso)
        const runningStageEtas = stages
          .filter((st) => st && st.status === 'running' && st.eta_iso)
          .map((st) => st.eta_iso);

        if (!triggerInfo) {
          const candidateEtas = [];
          if (parsed.overall_eta_iso) candidateEtas.push(parsed.overall_eta_iso);
          for (const stEta of runningStageEtas) candidateEtas.push(stEta);
          if (parsed.human_intervention?.needed && parsed.human_intervention.eta_iso) {
            candidateEtas.push(parsed.human_intervention.eta_iso);
          }

          const uniqueEtas = Array.from(new Set(candidateEtas));

          let triggeredSet = etaTriggeredMap.get(pane.paneKey);
          if (!triggeredSet) {
            triggeredSet = new Set();
            etaTriggeredMap.set(pane.paneKey, triggeredSet);
          }

          const qualifiedEtas = uniqueEtas.filter((etaIso) => {
            const etaMs = Date.parse(etaIso);
            if (Number.isNaN(etaMs)) return false;
            if (nowMs < etaMs + ETA_REACHED_GRACE_MS) return false;
            if (!Number.isNaN(queriedAtMs) && queriedAtMs >= etaMs) return false;
            if (triggeredSet.has(etaIso)) return false;
            return true;
          });

          if (qualifiedEtas.length > 0) {
            for (const etaIso of qualifiedEtas) {
              triggeredSet.add(etaIso);
            }
            triggerInfo = {
              pane,
              trigger: 'eta_reached',
              etaIso: qualifiedEtas[0],
              initialStep: '到达预计完成/介入节点，自动影子分析同步进度...',
            };
          }
        }

        // Trigger C: Overdue (已超) periodic re-check (self-heals stale overdue tasks even when queriedAt >= etaMs)
        if (!triggerInfo) {
          const overdueCandidates = Array.from(new Set([
            ...(parsed.overall_eta_iso ? [parsed.overall_eta_iso] : []),
            ...runningStageEtas,
          ]));
          const overdueEtas = overdueCandidates.filter((etaIso) => {
            const etaMs = Date.parse(etaIso);
            return !Number.isNaN(etaMs) && nowMs >= etaMs + ETA_REACHED_GRACE_MS;
          });
          const lastOverdueAt = overdueTriggeredAtMap.get(pane.paneKey) || 0;
          const overdueCooldownOk = lastOverdueAt === 0 || (nowMs - lastOverdueAt) >= OVERDUE_COOLDOWN_MS;

          if (overdueEtas.length > 0 && elapsedSinceQueryMs >= OVERDUE_RECHECK_MS && overdueCooldownOk) {
            overdueTriggeredAtMap.set(pane.paneKey, nowMs);
            triggerInfo = {
              pane,
              trigger: 'eta_overdue',
              etaIso: overdueEtas[0],
              initialStep: '任务已超过预计完成时间，自动影子分析刷新最新进度与 ETA...',
            };
          }
        }

        // Trigger D: Initializing / Missing-ETA follow-up (populates real iter/speed/ETA once warmup finishes)
        if (!triggerInfo) {
          const hasMissingOverallEta = !parsed.overall_eta_iso;
          const hasRunningStageMissingEta = stages.some(
            (st) => st && st.status === 'running' && !st.eta_iso,
          );
          const isZeroIterInitializing = parsed.metrics?.current_step === 0
            && /初始化|待采样/i.test(String(parsed.metrics?.speed || ''));
          const lastInitAt = initTriggeredAtMap.get(pane.paneKey) || 0;
          const initCooldownOk = lastInitAt === 0 || (nowMs - lastInitAt) >= INIT_COOLDOWN_MS;

          if (
            (hasMissingOverallEta || hasRunningStageMissingEta || isZeroIterInitializing)
            && elapsedSinceQueryMs >= INIT_RECHECK_MS
            && initCooldownOk
          ) {
            initTriggeredAtMap.set(pane.paneKey, nowMs);
            triggerInfo = {
              pane,
              trigger: 'initializing_followup',
              etaIso: null,
              initialStep: '任务处于初始化/待采样阶段，自动影子分析获取最新迭代速度与 ETA...',
            };
          }
        }
      } else {
        // Non-running incomplete tasks (queued / waiting_human / legacy completed with pending stages)
        let activeEntry = gpuActiveTracker.get(pane.paneKey);
        if (!activeEntry) {
          activeEntry = {
            sawIdleForReportAt: null,
            lastObservedTelRef: null,
            lastObservedCollectedAt: null,
            lastAutoTriggeredAtMs: 0,
          };
          gpuActiveTracker.set(pane.paneKey, activeEntry);
        }

        // Trigger (c): Bound GPU becomes active again (utilPct >= 10 || memUsedMiB >= 2000)
        if (hasActiveBoundGpu) {
          const reportStamp = queriedAtIso || 'seen';
          const sawIdleSinceReport = Boolean(
            activeEntry.sawIdleForReportAt && activeEntry.sawIdleForReportAt === reportStamp,
          );
          const activeCooldownOk = activeEntry.lastAutoTriggeredAtMs === 0
            || (nowMs - activeEntry.lastAutoTriggeredAtMs) >= GPU_ACTIVE_COOLDOWN_MS;

          if ((sawIdleSinceReport || elapsedSinceQueryMs >= GPU_ACTIVE_RECHECK_MS) && activeCooldownOk) {
            activeEntry.lastAutoTriggeredAtMs = nowMs;
            activeEntry.sawIdleForReportAt = null;
            triggerInfo = {
              pane,
              trigger: 'gpu_active',
              etaIso: null,
              initialStep: '检测到绑定 GPU 重新活跃，自动影子分析同步最新阶段状态...',
            };
          }
        }

        // Trigger (a1): Pending stage scheduled start_iso / eta_iso (and queued overall_eta_iso) reached (one-shot)
        const pendingStageTimestamps = [];
        for (const st of pendingStages) {
          if (st.start_iso) pendingStageTimestamps.push(st.start_iso);
          if (st.eta_iso) pendingStageTimestamps.push(st.eta_iso);
        }

        if (!triggerInfo) {
          const candidateEtas = [...pendingStageTimestamps];
          if (parsed.status === 'queued' && parsed.overall_eta_iso) {
            candidateEtas.push(parsed.overall_eta_iso);
          }
          if (parsed.human_intervention?.needed && parsed.human_intervention.eta_iso) {
            candidateEtas.push(parsed.human_intervention.eta_iso);
          }

          const uniqueEtas = Array.from(new Set(candidateEtas));
          let triggeredSet = etaTriggeredMap.get(pane.paneKey);
          if (!triggeredSet) {
            triggeredSet = new Set();
            etaTriggeredMap.set(pane.paneKey, triggeredSet);
          }

          const qualifiedEtas = uniqueEtas.filter((etaIso) => {
            const etaMs = Date.parse(etaIso);
            if (Number.isNaN(etaMs)) return false;
            if (nowMs < etaMs + ETA_REACHED_GRACE_MS) return false;
            if (!Number.isNaN(queriedAtMs) && queriedAtMs >= etaMs) return false;
            if (triggeredSet.has(etaIso)) return false;
            return true;
          });

          if (qualifiedEtas.length > 0) {
            for (const etaIso of qualifiedEtas) {
              triggeredSet.add(etaIso);
            }
            triggerInfo = {
              pane,
              trigger: 'eta_reached',
              etaIso: qualifiedEtas[0],
              initialStep: '到达待执行阶段计划时间，自动影子分析同步最新状态...',
            };
          }
        }

        // Trigger (a2): Pending stage scheduled start_iso / eta_iso (and queued overall_eta_iso) overdue periodic re-check
        const lastOverdueAt = overdueTriggeredAtMap.get(pane.paneKey) || 0;
        const overdueCooldownOk = lastOverdueAt === 0 || (nowMs - lastOverdueAt) >= OVERDUE_COOLDOWN_MS;

        if (!triggerInfo) {
          const overdueCandidates = Array.from(new Set([
            ...pendingStageTimestamps,
            ...(parsed.status === 'queued' && parsed.overall_eta_iso ? [parsed.overall_eta_iso] : []),
          ]));
          const overdueEtas = overdueCandidates.filter((etaIso) => {
            const etaMs = Date.parse(etaIso);
            return !Number.isNaN(etaMs) && nowMs >= etaMs + ETA_REACHED_GRACE_MS;
          });

          if (overdueEtas.length > 0 && elapsedSinceQueryMs >= OVERDUE_RECHECK_MS && overdueCooldownOk) {
            overdueTriggeredAtMap.set(pane.paneKey, nowMs);
            triggerInfo = {
              pane,
              trigger: 'eta_overdue',
              etaIso: overdueEtas[0],
              initialStep: '待执行阶段已超过计划时间，自动影子分析刷新最新状态...',
            };
          }
        }

        // Trigger (b): Auto-supervision timer/cron follow-up when pending stage has no start_iso/eta_iso
        if (!triggerInfo) {
          const nextPendingStage = pendingStages[0] || null;
          const nextPendingUnscheduled = nextPendingStage
            ? (!nextPendingStage.start_iso && !nextPendingStage.eta_iso)
            : (parsed.status === 'queued' && !parsed.overall_eta_iso);

          if (
            hasTimerOrCron
            && nextPendingUnscheduled
            && elapsedSinceQueryMs >= OVERDUE_RECHECK_MS
            && overdueCooldownOk
          ) {
            overdueTriggeredAtMap.set(pane.paneKey, nowMs);
            triggerInfo = {
              pane,
              trigger: 'timer_followup',
              etaIso: null,
              initialStep: '检测到自动定时/值守任务存在待执行阶段，自动影子分析同步最新进度...',
            };
          }
        }
      }

      if (triggerInfo) {
        planned.push(triggerInfo);
        if (!dueByHost.has(pane.host)) dueByHost.set(pane.host, []);
        dueByHost.get(pane.host).push(triggerInfo);
      }
    }

    if (planned.length === 0) {
      return Promise.resolve({ triggered: [], results: [] });
    }

    const runs = Array.from(dueByHost.values()).map(async (hostItems) => {
      const hostTriggered = [];
      for (const item of hostItems) {
        if (closed || activeQueries.has(item.pane.paneKey)) continue;
        const report = await runPaneQuery({
          paneKey: item.pane.paneKey,
          mode: 'readonly',
          initialStep: item.initialStep,
        });
        hostTriggered.push({
          paneKey: item.pane.paneKey,
          trigger: item.trigger,
          etaIso: item.etaIso,
          report,
        });
      }
      return hostTriggered;
    });

    const combined = Promise.all(runs).then((nested) => {
      const triggered = nested.flat();
      return {
        triggered,
        results: triggered.map((t) => t.report),
      };
    });
    combined.catch(() => {});
    return combined;
  }

  function startTelemetryTimer() {
    if (telemetryTimer) {
      clearInterval(telemetryTimer);
      telemetryTimer = null;
    }
    if (!startBackgroundLoops || closed) return;
    const intervalMs = Math.max(5, store.getConfig().pollIntervalSec) * 1000;
    telemetryTimer = setInterval(() => {
      refreshAllTelemetry().catch(() => {});
    }, intervalMs);
    telemetryTimer.unref?.();
  }

  function startTimers() {
    if (!startBackgroundLoops || closed) return;
    startTelemetryTimer();

    autoQueryTimer = setInterval(() => {
      checkAutoQueries().catch(() => {});
      checkEventDrivenQueries().catch(() => {});
    }, 30000);
    autoQueryTimer.unref?.();

    alertTimer = setInterval(() => {
      evaluateAndBroadcastAlerts(false);
    }, 30000);
    alertTimer.unref?.();

    sseHeartbeatTimer = setInterval(() => {
      for (const client of Array.from(sseClients)) {
        if (!client.writer.write(': keepalive\n\n')) {
          dropSseClient(client);
        }
      }
    }, 25000);
    sseHeartbeatTimer.unref?.();

    // Kick off initial telemetry poll right away
    refreshAllTelemetry().catch(() => {});
  }

  function serveStatic(req, res, pathname, searchParams) {
    staticAssets.serve(req, res, pathname, searchParams);
  }

  async function handleApi(req, res, pathname, url) {
    const method = req.method || 'GET';

    // Health endpoint
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        now: getNowIso(),
        uptimeSec: Math.round((Date.now() - startedAtMs) / 1000),
      });
    }

    // State snapshot / incremental delta sync
    if ((method === 'GET' || method === 'HEAD') && pathname === '/api/state') {
      const view = url?.searchParams?.get('view') === 'compact' ? 'compact' : 'full';
      const rawSinceRev = url?.searchParams?.get('sinceRev');
      const clientBootId = url?.searchParams?.get('bootId') || '';

      if (rawSinceRev !== null && rawSinceRev !== '') {
        syncTimeSensitiveState();
        const sinceRev = Number.parseInt(rawSinceRev, 10);
        if (clientBootId === bootId && Number.isInteger(sinceRev)) {
          if (sinceRev === stateRev) {
            return sendJson(res, 200, {
              ok: true,
              unchanged: true,
              rev: stateRev,
              bootId,
            });
          }
          if (view === 'compact') {
            const slice = getDeltaSliceSince(sinceRev);
            if (slice && slice.length > 0) {
              const deltaPayload = {
                ok: true,
                delta: true,
                bootId,
                baseRev: sinceRev,
                rev: stateRev,
                now: lastCompactSnapshot.now,
                patches: slice.map((s) => ({
                  rev: s.rev,
                  baseRev: s.baseRev,
                  now: s.now,
                  patch: s.patch,
                  ...(s.hint ? { hint: s.hint } : {}),
                })),
              };
              const deltaRawBytes = Buffer.byteLength(JSON.stringify(deltaPayload));
              const fullCompactEntry = getCachedStateResponse('compact');
              if (deltaRawBytes < fullCompactEntry.raw.length) {
                return sendJson(res, 200, deltaPayload);
              }
            }
          }
        }
        const fallbackState = view === 'compact' ? lastCompactSnapshot : buildFullState();
        return sendJson(res, 200, {
          ok: true,
          full: true,
          rev: stateRev,
          bootId,
          state: fallbackState,
        });
      }

      const cachedEntry = getCachedStateResponse(view);
      return sendJson(res, 200, null, {
        preCompressed: cachedEntry,
        etag: cachedEntry.etag,
        cacheControl: 'no-cache',
      });
    }

    // On-demand lazy detail for a single pinned pane (tmux previewLines + report rawText)
    if ((method === 'GET' || method === 'HEAD') && pathname === '/api/panes/detail') {
      const paneKey = String(url?.searchParams?.get('paneKey') ?? '').trim();
      if (!paneKey) {
        return sendJson(res, 400, { ok: false, error: 'paneKey query parameter is required' });
      }
      const pinned = store.getConfig().pinnedPanes.find((p) => p.paneKey === paneKey);
      const parsedKey = parsePaneKey(paneKey);
      const host = pinned?.host || parsedKey.host;
      const target = pinned?.target || parsedKey.target;
      const hostTel = telemetry[host];
      const livePane = Array.isArray(hostTel?.panes)
        ? (hostTel.panes.find((p) => p.paneKey === paneKey)
          || hostTel.panes.find((p) => p.target === target)
          || null)
        : null;
      const report = store.getReport(paneKey);
      const payload = {
        ok: true,
        paneKey,
        host,
        target,
        collectedAt: hostTel?.collectedAt ?? null,
        previewLines: Array.isArray(livePane?.previewLines) ? livePane.previewLines : [],
        rawText: typeof report?.rawText === 'string' ? report.rawText : '',
        hasRawText: Boolean(typeof report?.rawText === 'string' && report.rawText.length > 0),
        reportFinishedAt: report?.finishedAt ?? null,
      };
      const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
      const etag = `"detail-${sha256Short(rawBuf, 12)}"`;
      const preCompressed = buildCompressedEntry(rawBuf, { etag, brQuality: 4, gzipLevel: 5 });
      return sendJson(res, 200, null, {
        preCompressed,
        etag,
        cacheControl: 'no-cache',
      });
    }

    // On-demand pane discovery list for Servers Modal (all panes with concise previewLines)
    if ((method === 'GET' || method === 'HEAD') && pathname === '/api/panes/discovery') {
      const filterHost = String(url?.searchParams?.get('host') ?? '').trim();
      const hosts = {};
      for (const [host, tel] of Object.entries(telemetry)) {
        if (filterHost && host !== filterHost) continue;
        if (!tel || typeof tel !== 'object') continue;
        hosts[host] = {
          collectedAt: tel.collectedAt ?? null,
          reachable: Boolean(tel.reachable),
          panes: Array.isArray(tel.panes)
            ? tel.panes.map((p) => ({
                ...p,
                previewLines: Array.isArray(p.previewLines) ? p.previewLines.slice(-5) : [],
              }))
            : [],
        };
      }
      const payload = { ok: true, rev: stateRev, bootId, hosts };
      const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
      const etag = `"disc-${sha256Short(rawBuf, 12)}"`;
      const preCompressed = buildCompressedEntry(rawBuf, { etag, brQuality: 4, gzipLevel: 5 });
      return sendJson(res, 200, null, {
        preCompressed,
        etag,
        cacheControl: 'no-cache',
      });
    }

    // Server-Sent Events stream (supports ?mode=delta&sinceRev=<N>&bootId=<B> + gzip Z_SYNC_FLUSH)
    if (method === 'GET' && pathname === '/api/events') {
      syncTimeSensitiveState();
      const mode = url?.searchParams?.get('mode') === 'delta' ? 'delta' : 'legacy';
      const rawSinceRev = url?.searchParams?.get('sinceRev');
      const clientBootId = url?.searchParams?.get('bootId') || '';
      const writer = createSseWriter(req, res, { allowGzip: true });
      const client = { writer, mode };

      writer.write('retry: 3000\n\n');
      sseClients.add(client);

      if (mode === 'delta') {
        const sinceRev = rawSinceRev !== null && rawSinceRev !== ''
          ? Number.parseInt(rawSinceRev, 10)
          : Number.NaN;
        if (clientBootId === bootId && Number.isInteger(sinceRev) && sinceRev === stateRev) {
          sendSseEvent(client, 'sync', { rev: stateRev, bootId, upToDate: true });
        } else {
          const missed = (clientBootId === bootId && Number.isInteger(sinceRev))
            ? getDeltaSliceSince(sinceRev)
            : null;
          if (missed && missed.length > 0 && missed.length <= 20) {
            for (const entry of missed) {
              sendSseEvent(client, 'state_delta', entry);
            }
          } else {
            sendSseEvent(client, 'state', lastCompactSnapshot);
          }
        }
      } else {
        sendSseEvent(client, 'state', buildFullState());
      }

      req.on('close', () => {
        dropSseClient(client);
      });
      return;
    }

    // POST /api/telemetry/refresh
    if (method === 'POST' && pathname === '/api/telemetry/refresh') {
      const body = await readJsonBody(req);
      if (body.host) {
        const host = String(body.host).trim();
        if (!HOST_NAME_RE.test(host)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid host name' });
        }
        const hostResult = await refreshHostTelemetry(host);
        if (body.compact === true) {
          return sendJson(res, 200, { ok: true, rev: stateRev, bootId });
        }
        const { alerts, handledAlerts } = getAlertBuckets();
        return sendJson(res, 200, {
          ok: true,
          telemetry: { [host]: hostResult },
          alerts,
          handledAlerts,
        });
      }
      const allTel = await refreshAllTelemetry();
      if (body.compact === true) {
        return sendJson(res, 200, { ok: true, rev: stateRev, bootId });
      }
      const { alerts, handledAlerts } = getAlertBuckets();
      return sendJson(res, 200, {
        ok: true,
        telemetry: allTel,
        alerts,
        handledAlerts,
      });
    }

    // POST /api/servers
    if (method === 'POST' && pathname === '/api/servers') {
      const body = await readJsonBody(req);
      const host = String(body.host ?? '').trim();
      if (!host || !HOST_NAME_RE.test(host)) {
        return sendJson(res, 400, { ok: false, error: 'Valid host name is required' });
      }
      const { server, config } = store.addServer({
        host,
        label: body.label,
        enabled: body.enabled,
      });
      commitStateChange({ hint: { type: 'config' } });
      broadcastLegacy('state', buildFullState());
      if (server.enabled) {
        refreshHostTelemetry(host).catch(() => {});
      }
      return sendJson(res, 200, { ok: true, server, config });
    }

    // POST /api/servers/remove
    if (method === 'POST' && pathname === '/api/servers/remove') {
      const body = await readJsonBody(req);
      const host = String(body.host ?? '').trim();
      if (!host) {
        return sendJson(res, 400, { ok: false, error: 'host is required' });
      }
      const { removed, config } = store.removeServer(host);
      delete telemetry[host];
      evaluateAndBroadcastAlerts(false, { emitDelta: false });
      commitStateChange({ hint: { type: 'config' } });
      broadcastLegacy('state', buildFullState());
      return sendJson(res, 200, { ok: true, removed, config });
    }

    // POST /api/servers/reorder
    if (method === 'POST' && pathname === '/api/servers/reorder') {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.hosts)) {
        return sendJson(res, 400, { ok: false, error: 'hosts must be an array of host names' });
      }
      const servers = store.reorderServers(body.hosts);
      commitStateChange({ hint: { type: 'config' } });
      broadcastLegacy('state', buildFullState());
      return sendJson(res, 200, { ok: true, servers });
    }

    // POST /api/panes/pin
    if (method === 'POST' && pathname === '/api/panes/pin') {
      const body = await readJsonBody(req);
      const host = String(body.host ?? '').trim();
      const target = String(body.target ?? '').trim();
      if (!host || !HOST_NAME_RE.test(host) || !target) {
        return sendJson(res, 400, { ok: false, error: 'Valid host and target are required' });
      }
      const { pane, config } = store.pinPane({
        host,
        target,
        taskId: body.taskId,
        label: body.label,
        autoQueryMinutes: body.autoQueryMinutes,
        taskScope: body.taskScope,
        gpuHints: body.gpuHints,
        trainTarget: body.trainTarget,
      });
      evaluateAndBroadcastAlerts(false, { emitDelta: false });
      commitStateChange({ hint: { type: 'config' } });
      broadcastLegacy('state', buildFullState());
      return sendJson(res, 200, { ok: true, pane, config });
    }

    // POST /api/panes/update
    if (method === 'POST' && pathname === '/api/panes/update') {
      const body = await readJsonBody(req);
      const paneKey = String(body.paneKey ?? '').trim();
      if (!paneKey) {
        return sendJson(res, 400, { ok: false, error: 'paneKey is required' });
      }
      const updated = store.updatePane({
        paneKey,
        label: body.label,
        autoQueryMinutes: body.autoQueryMinutes,
        taskScope: body.taskScope,
        gpuHints: body.gpuHints,
        trainTarget: body.trainTarget,
      });
      if (!updated) {
        return sendJson(res, 404, { ok: false, error: `Pinned pane not found: ${paneKey}` });
      }
      commitStateChange({ hint: { type: 'config' } });
      broadcastLegacy('state', buildFullState());
      return sendJson(res, 200, { ok: true, pane: updated.pane, config: updated.config });
    }

    // POST /api/panes/unpin
    if (method === 'POST' && pathname === '/api/panes/unpin') {
      const body = await readJsonBody(req);
      const paneKey = String(body.paneKey ?? '').trim();
      if (!paneKey) {
        return sendJson(res, 400, { ok: false, error: 'paneKey is required' });
      }
      const { removed, config } = store.unpinPane(paneKey);
      evaluateAndBroadcastAlerts(false, { emitDelta: false });
      commitStateChange({ hint: { type: 'config' } });
      broadcastLegacy('state', buildFullState());
      return sendJson(res, 200, { ok: true, removed, config });
    }

    // POST /api/panes/reorder
    if (method === 'POST' && pathname === '/api/panes/reorder') {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.paneKeys)) {
        return sendJson(res, 400, { ok: false, error: 'paneKeys must be an array of paneKey strings' });
      }
      const pinnedPanes = store.reorderPinnedPanes(body.paneKeys);
      commitStateChange({ hint: { type: 'config' } });
      broadcastLegacy('state', buildFullState());
      return sendJson(res, 200, { ok: true, pinnedPanes });
    }

    // POST /api/query
    if (method === 'POST' && pathname === '/api/query') {
      const body = await readJsonBody(req);
      let paneKey = String(body.paneKey ?? '').trim();
      if (!paneKey && body.host && body.target) {
        paneKey = makePaneKey(body.host, body.target, body.taskId);
      }
      const { host, target } = parsePaneKey(paneKey);
      if (!host || !HOST_NAME_RE.test(host) || !target) {
        return sendJson(res, 400, { ok: false, error: 'Valid paneKey (host::target) is required' });
      }

      const mode = body.mode === undefined
        ? 'readonly'
        : (body.mode === 'readonly' || body.mode === 'live' ? body.mode : null);
      if (!mode) {
        return sendJson(res, 400, { ok: false, error: 'mode must be "live" or "readonly"' });
      }

      if (activeQueries.has(paneKey)) {
        return sendJson(res, 409, {
          ok: false,
          error: 'Query already running for this pane',
          paneKey,
          queryStatus: queryStatus[paneKey] || null,
        });
      }

      const queryPromise = runPaneQuery({
        paneKey,
        mode,
        customPrompt: body.customPrompt,
      });

      if (body.sync === true) {
        const envelope = await queryPromise;
        return sendJson(res, 200, {
          ok: envelope.ok,
          paneKey,
          report: envelope,
          error: envelope.error,
        });
      }

      queryPromise.catch(() => {});
      return sendJson(res, 202, {
        ok: true,
        started: true,
        paneKey,
        mode,
        queryStatus: queryStatus[paneKey] || null,
      });
    }

    // POST /api/query-all
    if (method === 'POST' && pathname === '/api/query-all') {
      const body = await readJsonBody(req);
      const mode = body.mode === undefined
        ? 'readonly'
        : (body.mode === 'readonly' || body.mode === 'live' ? body.mode : null);
      if (!mode) {
        return sendJson(res, 400, { ok: false, error: 'mode must be "live" or "readonly"' });
      }
      const host = body.host ? String(body.host).trim() : undefined;
      if (host && !HOST_NAME_RE.test(host)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid host name' });
      }

      const { queuedPaneKeys, skippedPaneKeys, promise } = scheduleQueryAll({
        mode,
        host,
        customPrompt: body.customPrompt,
      });

      if (body.sync === true) {
        const results = await promise;
        return sendJson(res, 200, {
          ok: true,
          mode,
          queuedPaneKeys,
          skippedPaneKeys,
          results,
        });
      }

      return sendJson(res, 202, {
        ok: true,
        started: true,
        mode,
        queuedPaneKeys,
        skippedPaneKeys,
      });
    }

    // POST /api/notify — external webhook push to refresh telemetry + trigger Shadow Fork
    if (method === 'POST' && pathname === '/api/notify') {
      const body = await readJsonBody(req);
      const mode = body.mode === undefined
        ? 'readonly'
        : (body.mode === 'readonly' || body.mode === 'live' ? body.mode : null);
      if (!mode) {
        return sendJson(res, 400, { ok: false, error: 'mode must be "live" or "readonly"' });
      }

      const reason = body.reason !== undefined && body.reason !== null
        ? String(body.reason).trim()
        : '';
      const rawPaneKey = body.paneKey !== undefined && body.paneKey !== null
        ? String(body.paneKey).trim()
        : '';
      const rawHost = body.host !== undefined && body.host !== null
        ? String(body.host).trim()
        : '';
      const rawTarget = body.target !== undefined && body.target !== null
        ? String(body.target).trim()
        : '';
      const hasGpu = body.gpu !== undefined && body.gpu !== null && body.gpu !== '';

      let gpuIdx = null;
      if (hasGpu) {
        const parsedGpu = Number(body.gpu);
        if (!Number.isInteger(parsedGpu) || parsedGpu < 0) {
          return sendJson(res, 400, { ok: false, error: 'gpu must be a non-negative integer CUDA index' });
        }
        gpuIdx = parsedGpu;
      }

      const config = store.getConfig();
      const state = store.getState();
      const matchedSet = new Set();
      const hostsToRefresh = new Set();

      if (rawPaneKey) {
        const { host, target } = parsePaneKey(rawPaneKey);
        if (!host || !HOST_NAME_RE.test(host) || !target) {
          return sendJson(res, 400, { ok: false, error: 'Valid paneKey (host::target) is required' });
        }
        matchedSet.add(rawPaneKey);
        hostsToRefresh.add(host);
      } else if (rawHost && rawTarget) {
        if (!HOST_NAME_RE.test(rawHost)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid host name' });
        }
        const scopedMatches = config.pinnedPanes.filter(
          (p) => p.host === rawHost && p.target === rawTarget,
        );
        if (scopedMatches.length > 0) {
          for (const p of scopedMatches) matchedSet.add(p.paneKey);
        } else {
          matchedSet.add(makePaneKey(rawHost, rawTarget));
        }
        hostsToRefresh.add(rawHost);
      } else if (rawHost && gpuIdx !== null) {
        if (!HOST_NAME_RE.test(rawHost)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid host name' });
        }
        hostsToRefresh.add(rawHost);
        for (const pane of config.pinnedPanes) {
          if (pane.host !== rawHost) continue;
          const reportIndices = state.reports[pane.paneKey]?.parsed?.gpu_indices;
          const hintIndices = pane.gpuHints;
          const indices = Array.isArray(reportIndices) && reportIndices.length > 0
            ? reportIndices
            : (Array.isArray(hintIndices) ? hintIndices : []);
          if (indices.some((idx) => Number(idx) === gpuIdx)) {
            matchedSet.add(pane.paneKey);
          }
        }
      } else if (rawHost) {
        if (!HOST_NAME_RE.test(rawHost)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid host name' });
        }
        hostsToRefresh.add(rawHost);
        for (const pane of config.pinnedPanes) {
          if (pane.host === rawHost) {
            matchedSet.add(pane.paneKey);
          }
        }
      } else {
        return sendJson(res, 400, {
          ok: false,
          error: 'Provide paneKey, host+target, or host+gpu',
        });
      }

      // Refresh live telemetry on affected host(s) first so GPU matrix & Shadow Fork see latest state
      await Promise.allSettled(
        Array.from(hostsToRefresh).map((h) => refreshHostTelemetry(h, { triggerEventDriven: false })),
      );

      const matched = Array.from(matchedSet);
      const started = [];
      const skipped = [];
      const byHost = new Map();

      for (const paneKey of matched) {
        if (activeQueries.has(paneKey)) {
          skipped.push(paneKey);
          continue;
        }
        started.push(paneKey);
        const { host } = parsePaneKey(paneKey);
        if (!byHost.has(host)) byHost.set(host, []);
        byHost.get(host).push(paneKey);
      }

      const initialStep = reason
        ? `收到通知 (${reason})，正在影子分析...`
        : '收到外部更新通知，正在影子分析...';
      const nowIso = getNowIso();

      // Immediately notify open browsers via SSE query_progress & alert refresh
      for (const paneKey of started) {
        updateQueryStatus(paneKey, {
          state: 'running',
          mode,
          step: initialStep,
          trace: [],
          startedAt: nowIso,
        });
      }
      evaluateAndBroadcastAlerts(true);

      const runPromise = Promise.all(
        Array.from(byHost.values()).map(async (paneKeys) => {
          const hostResults = [];
          for (const paneKey of paneKeys) {
            if (closed || activeQueries.has(paneKey)) continue;
            const resEnv = await runPaneQuery({
              paneKey,
              mode,
              initialStep,
            });
            hostResults.push(resEnv);
          }
          return hostResults;
        }),
      ).then((nested) => nested.flat());

      if (body.sync === true) {
        const results = await runPromise;
        return sendJson(res, 200, {
          ok: true,
          matched,
          started,
          skipped,
          mode,
          reason,
          results,
        });
      }

      runPromise.catch(() => {});
      return sendJson(res, 200, {
        ok: true,
        matched,
        started,
        skipped,
        mode,
        reason,
      });
    }

    // POST /api/interventions/ack
    if (method === 'POST' && pathname === '/api/interventions/ack') {
      const body = await readJsonBody(req);
      const paneKey = String(body.paneKey ?? '').trim();
      const status = String(body.status ?? '').trim();
      if (!paneKey) {
        return sendJson(res, 400, { ok: false, error: 'paneKey is required' });
      }
      if (!['open', 'handled', 'snoozed'].includes(status)) {
        return sendJson(res, 400, { ok: false, error: 'status must be "open", "handled", or "snoozed"' });
      }

      const nowMs = nowFn().getTime();
      const report = store.getReport(paneKey);
      const forEtaIso = resolveAckForEtaIso(report);

      let snoozeUntil = null;
      if (status === 'snoozed') {
        const mins = Number(body.snoozeMinutes);
        const snoozeMins = Number.isFinite(mins) && mins > 0 ? mins : 30;
        snoozeUntil = formatLocalIso(new Date(nowMs + snoozeMins * 60000));
      }

      const interventionState = store.setInterventionState(paneKey, {
        status,
        snoozeUntil,
        note: body.note !== undefined ? String(body.note) : '',
        updatedAt: formatLocalIso(new Date(nowMs)),
        forEtaIso,
      });

      const { alerts, handledAlerts } = evaluateAndBroadcastAlerts(false, { emitDelta: false });
      commitStateChange({ hint: { type: 'intervention', paneKey } });
      broadcastLegacy('state', buildFullState());
      return sendJson(res, 200, {
        ok: true,
        paneKey,
        state: interventionState,
        interventionState,
        alerts,
        handledAlerts,
      });
    }

    // PUT /api/settings
    if (method === 'PUT' && pathname === '/api/settings') {
      const body = await readJsonBody(req);
      const prevPoll = store.getConfig().pollIntervalSec;
      const config = store.updateSettings({
        pollIntervalSec: body.pollIntervalSec,
        alertLeadMinutes: body.alertLeadMinutes,
        promptTemplate: body.promptTemplate,
      });
      if (config.pollIntervalSec !== prevPoll) {
        startTelemetryTimer();
      }
      const { alerts, handledAlerts } = evaluateAndBroadcastAlerts(false, { emitDelta: false });
      commitStateChange({ hint: { type: 'config' } });
      broadcastLegacy('state', buildFullState());
      return sendJson(res, 200, { ok: true, config, alerts, handledAlerts });
    }

    // POST /api/settings/reset-prompt
    if (method === 'POST' && pathname === '/api/settings/reset-prompt') {
      const config = store.resetPromptTemplate();
      commitStateChange({ hint: { type: 'config' } });
      broadcastLegacy('state', buildFullState());
      return sendJson(res, 200, { ok: true, config });
    }

    // GET /api/assistant/state — built-in Webpage Manager AI state + local agy conversations
    if (method === 'GET' && pathname === '/api/assistant/state') {
      let localConversations = [];
      try {
        if (typeof siteAssistant.listLocalConversations === 'function') {
          const list = await siteAssistant.listLocalConversations(20);
          if (Array.isArray(list)) localConversations = list;
        }
      } catch {
        localConversations = [];
      }
      return sendJson(res, 200, {
        ok: true,
        assistant: buildAssistantSnapshot(),
        localConversations,
      });
    }

    // POST /api/assistant/new — create a fresh or resumed Webpage Manager AI session
    if (method === 'POST' && pathname === '/api/assistant/new') {
      const body = await readJsonBody(req);
      const conversationId = body.conversationId !== undefined && body.conversationId !== null
        ? String(body.conversationId).trim() || null
        : null;
      const title = body.title !== undefined && body.title !== null
        ? String(body.title).trim()
        : '';
      const { session } = store.createAssistantSession({ title, conversationId });
      const assistant = buildAssistantSnapshot();
      broadcastLegacy('assistant_state', { assistant });
      commitStateChange({ hint: { type: 'assistant_state' } });
      return sendJson(res, 200, { ok: true, session, assistant });
    }

    // POST /api/assistant/select — switch active Webpage Manager AI session
    if (method === 'POST' && pathname === '/api/assistant/select') {
      const body = await readJsonBody(req);
      const sessionId = String(body.sessionId ?? '').trim();
      if (!sessionId) {
        return sendJson(res, 400, { ok: false, error: 'sessionId is required' });
      }
      const selected = store.selectAssistantSession(sessionId);
      if (!selected) {
        return sendJson(res, 404, { ok: false, error: `Assistant session not found: ${sessionId}` });
      }
      const assistant = buildAssistantSnapshot();
      broadcastLegacy('assistant_state', { assistant });
      commitStateChange({ hint: { type: 'assistant_state' } });
      return sendJson(res, 200, { ok: true, session: selected.session, assistant });
    }

    // POST /api/assistant/message — send prompt to built-in Webpage Manager AI (new or auto-resumed agy)
    if (method === 'POST' && pathname === '/api/assistant/message') {
      const body = await readJsonBody(req);
      const prompt = String(body.prompt ?? '').trim();
      if (!prompt) {
        return sendJson(res, 400, { ok: false, error: 'prompt is required' });
      }
      if (assistantRunState.active || siteAssistant.isRunning?.()) {
        return sendJson(res, 409, {
          ok: false,
          error: '网页管理 AI 正在执行上一轮任务，请稍候或先停止',
          assistant: buildAssistantSnapshot(),
        });
      }

      const explicitConvId = body.conversationId !== undefined && body.conversationId !== null
        ? String(body.conversationId).trim() || null
        : null;
      const saved = store.getAssistantState();
      let session = null;

      if (body.newConversation === true) {
        const created = store.createAssistantSession({
          title: prompt.replace(/\s+/g, ' ').slice(0, 28),
          conversationId: explicitConvId,
        });
        session = created.session;
      } else if (body.sessionId) {
        const sid = String(body.sessionId).trim();
        const selected = store.selectAssistantSession(sid);
        if (!selected) {
          return sendJson(res, 404, { ok: false, error: `Assistant session not found: ${sid}` });
        }
        session = selected.session;
      } else if (saved.activeSessionId) {
        session = saved.sessions.find((s) => s.id === saved.activeSessionId) || null;
      }

      if (!session) {
        const created = store.createAssistantSession({
          title: prompt.replace(/\s+/g, ' ').slice(0, 28),
          conversationId: explicitConvId,
        });
        session = created.session;
      } else if (explicitConvId && explicitConvId !== session.conversationId) {
        const updated = store.updateAssistantSession(session.id, { conversationId: explicitConvId });
        if (updated) session = updated.session;
      }

      const targetConversationId = body.newConversation === true
        ? explicitConvId
        : (explicitConvId || (saved.autoResume !== false ? (session.conversationId || null) : null));

      store.appendAssistantMessage(session.id, {
        role: 'user',
        text: prompt,
        ts: getNowIso(),
      });

      const startMs = Date.now();
      assistantRunState.active = true;
      assistantRunState.sessionId = session.id;
      assistantRunState.startedAt = getNowIso();
      assistantRunState.statusText = targetConversationId
        ? `正在续接 agy 会话 (${targetConversationId.slice(0, 8)})...`
        : '正在启动新的 agy 会话...';
      assistantRunState.liveText = '';
      assistantRunState.toolSteps = [];
      assistantRunState.conversationId = targetConversationId;

      broadcastLegacy('assistant_state', { assistant: buildAssistantSnapshot() });
      commitStateChange({ hint: { type: 'assistant_state' } });

      const sessionId = session.id;
      const turnPromise = (async () => {
        try {
          const onEvent = (ev) => {
            if (!ev || typeof ev !== 'object') return;
            if (ev.conversationId) {
              const cid = String(ev.conversationId).trim();
              if (cid && cid !== assistantRunState.conversationId) {
                assistantRunState.conversationId = cid;
                store.updateAssistantSession(sessionId, { conversationId: cid });
              }
            }
            if (ev.type === 'meta') {
              if (ev.statusText) assistantRunState.statusText = String(ev.statusText);
            } else if (ev.type === 'status') {
              if (ev.statusText || ev.text) {
                assistantRunState.statusText = String(ev.statusText || ev.text);
              }
            } else if (ev.type === 'tool') {
              const toolName = String(ev.toolName || ev.name || 'tool');
              const detail = String(ev.text || ev.statusText || '');
              assistantRunState.toolSteps.push({
                toolName,
                name: toolName,
                detail,
                ts: getNowIso(),
              });
              assistantRunState.statusText = detail || `执行工具: ${toolName}`;
            } else if (ev.type === 'delta') {
              if (typeof ev.text === 'string' && ev.text.length > 0) {
                if (ev.replace === true) {
                  assistantRunState.liveText = ev.text;
                } else {
                  assistantRunState.liveText += ev.text;
                }
              }
              if (ev.statusText) assistantRunState.statusText = String(ev.statusText);
            }
            broadcastLegacy('assistant_event', {
              sessionId,
              statusText: assistantRunState.statusText,
              liveText: assistantRunState.liveText,
              toolSteps: structuredClone(assistantRunState.toolSteps),
              conversationId: assistantRunState.conversationId,
            });
            commitStateChange({ hint: { type: 'assistant_event', sessionId } });
          };

          const resObj = await siteAssistant.sendMessage({
            prompt,
            conversationId: targetConversationId,
            model: body.model || null,
            onEvent,
          });

          const finalConvId = resObj?.conversationId
            || assistantRunState.conversationId
            || targetConversationId
            || null;
          if (finalConvId) {
            store.updateAssistantSession(sessionId, { conversationId: finalConvId });
          }

          const finalToolSteps = Array.isArray(resObj?.toolSteps) && resObj.toolSteps.length > 0
            ? resObj.toolSteps
            : structuredClone(assistantRunState.toolSteps);

          const replyText = typeof resObj?.reply === 'string' && resObj.reply.trim()
            ? resObj.reply
            : (assistantRunState.liveText
              || (resObj?.cancelled
                ? '（已停止生成）'
                : (resObj?.error ? `执行失败：${resObj.error}` : '（未返回文本回复）')));

          const savedMsg = store.appendAssistantMessage(sessionId, {
            role: 'assistant',
            text: replyText,
            ts: getNowIso(),
            durationMs: typeof resObj?.durationMs === 'number'
              ? resObj.durationMs
              : Math.max(0, Date.now() - startMs),
            toolSteps: finalToolSteps,
            touchedFrontend: Boolean(resObj?.touchedFrontend),
            touchedBackend: Boolean(resObj?.touchedBackend),
            cancelled: Boolean(resObj?.cancelled),
            error: resObj?.ok ? null : (resObj?.error || (resObj?.cancelled ? '已取消' : 'AI 执行失败')),
          });

          assistantRunState.active = false;
          assistantRunState.sessionId = null;
          assistantRunState.startedAt = null;
          assistantRunState.statusText = '';
          assistantRunState.liveText = '';
          assistantRunState.toolSteps = [];
          assistantRunState.conversationId = null;

          const assistant = buildAssistantSnapshot();
          broadcastLegacy('assistant_done', {
            sessionId,
            ok: Boolean(resObj?.ok),
            cancelled: Boolean(resObj?.cancelled),
            conversationId: finalConvId,
            message: savedMsg?.message || null,
            assistant,
          });
          commitStateChange({ hint: { type: 'assistant_done', sessionId } });

          return {
            ok: Boolean(resObj?.ok),
            cancelled: Boolean(resObj?.cancelled),
            conversationId: finalConvId,
            message: savedMsg?.message || null,
            error: resObj?.ok ? null : (resObj?.error || null),
            assistant,
          };
        } catch (err) {
          const errMsg = err?.message || String(err);
          const savedMsg = store.appendAssistantMessage(sessionId, {
            role: 'assistant',
            text: `执行异常：${errMsg}`,
            ts: getNowIso(),
            durationMs: Math.max(0, Date.now() - startMs),
            toolSteps: structuredClone(assistantRunState.toolSteps),
            error: errMsg,
          });

          assistantRunState.active = false;
          assistantRunState.sessionId = null;
          assistantRunState.startedAt = null;
          assistantRunState.statusText = '';
          assistantRunState.liveText = '';
          assistantRunState.toolSteps = [];
          assistantRunState.conversationId = null;

          const assistant = buildAssistantSnapshot();
          broadcastLegacy('assistant_done', {
            sessionId,
            ok: false,
            error: errMsg,
            message: savedMsg?.message || null,
            assistant,
          });
          commitStateChange({ hint: { type: 'assistant_done', sessionId } });

          return {
            ok: false,
            conversationId: targetConversationId,
            message: savedMsg?.message || null,
            error: errMsg,
            assistant,
          };
        } finally {
          activeAssistantPromise = null;
        }
      })();

      activeAssistantPromise = turnPromise;

      if (body.sync === true) {
        const result = await turnPromise;
        return sendJson(res, 200, {
          ok: result.ok,
          sessionId,
          conversationId: result.conversationId,
          message: result.message,
          error: result.error,
          assistant: result.assistant,
        });
      }

      turnPromise.catch(() => {});
      return sendJson(res, 202, {
        ok: true,
        started: true,
        sessionId,
        assistant: buildAssistantSnapshot(),
      });
    }

    // POST /api/assistant/cancel — stop active Webpage Manager AI generation
    if (method === 'POST' && pathname === '/api/assistant/cancel') {
      if (assistantRunState.active) {
        assistantRunState.statusText = '正在停止生成...';
        broadcastLegacy('assistant_event', {
          sessionId: assistantRunState.sessionId,
          statusText: assistantRunState.statusText,
          liveText: assistantRunState.liveText,
          toolSteps: structuredClone(assistantRunState.toolSteps),
          conversationId: assistantRunState.conversationId,
        });
        commitStateChange({ hint: { type: 'assistant_event', sessionId: assistantRunState.sessionId } });
      }
      try {
        await siteAssistant.cancel?.();
      } catch {
        // Ignore cancel errors
      }
      if (activeAssistantPromise) {
        await Promise.race([
          activeAssistantPromise.catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 1500)),
        ]);
      }
      if (assistantRunState.active) {
        assistantRunState.active = false;
        assistantRunState.sessionId = null;
        assistantRunState.startedAt = null;
        assistantRunState.statusText = '';
        assistantRunState.liveText = '';
        assistantRunState.toolSteps = [];
        assistantRunState.conversationId = null;
        broadcastLegacy('assistant_done', {
          ok: false,
          cancelled: true,
          assistant: buildAssistantSnapshot(),
        });
        commitStateChange({ hint: { type: 'assistant_done' } });
      }
      return sendJson(res, 200, { ok: true, assistant: buildAssistantSnapshot() });
    }

    // GET /api/assistant/terminal/status — live interactive agy PTY tmux terminal status + local conversations
    if (method === 'GET' && pathname === '/api/assistant/terminal/status') {
      let status = {
        running: false,
        sessionName: 'trainmon_site_ai',
        paneCommand: null,
        conversationId: null,
        clients: 0,
      };
      if (typeof siteTerminal.getStatus === 'function') {
        const resStatus = await siteTerminal.getStatus();
        if (resStatus && typeof resStatus === 'object') {
          status = { ...status, ...resStatus };
        }
      }
      if (status.conversationId && status.conversationId !== store.getTerminalConversationId()) {
        store.setTerminalConversationId(status.conversationId);
        commitStateChange({ hint: { type: 'assistant_state' } });
      }
      let localConversations = [];
      try {
        if (typeof siteAssistant.listLocalConversations === 'function') {
          const list = await siteAssistant.listLocalConversations(20);
          if (Array.isArray(list)) localConversations = list;
        }
      } catch {
        localConversations = [];
      }
      return sendJson(res, 200, {
        ok: true,
        ...status,
        savedConversationId: store.getTerminalConversationId(),
        localConversations,
      });
    }

    // POST /api/assistant/terminal/session — ensure, start fresh, or resume an agy PTY tmux session
    if (method === 'POST' && pathname === '/api/assistant/terminal/session') {
      const body = await readJsonBody(req);
      const action = String(body.action ?? '').trim();
      if (!['ensure', 'new', 'resume'].includes(action)) {
        return sendJson(res, 400, { ok: false, error: 'action must be "ensure", "new", or "resume"' });
      }
      const cleanConvId = body.conversationId !== undefined && body.conversationId !== null
        ? String(body.conversationId).trim() || null
        : null;
      const cols = Number.isInteger(Number(body.cols)) && Number(body.cols) > 0
        ? Math.max(20, Math.min(400, Number(body.cols)))
        : undefined;
      const rows = Number.isInteger(Number(body.rows)) && Number(body.rows) > 0
        ? Math.max(5, Math.min(200, Number(body.rows)))
        : undefined;

      if (action === 'new') {
        store.setTerminalConversationId(null);
        if (typeof siteTerminal.restartSession === 'function') {
          await siteTerminal.restartSession({
            fresh: true,
            conversationId: null,
            ...(cols !== undefined ? { cols } : {}),
            ...(rows !== undefined ? { rows } : {}),
          });
        }
      } else if (action === 'resume') {
        if (!cleanConvId) {
          return sendJson(res, 400, { ok: false, error: 'conversationId is required for action "resume"' });
        }
        store.setTerminalConversationId(cleanConvId);
        if (typeof siteTerminal.restartSession === 'function') {
          await siteTerminal.restartSession({
            fresh: false,
            conversationId: cleanConvId,
            ...(cols !== undefined ? { cols } : {}),
            ...(rows !== undefined ? { rows } : {}),
          });
        }
      } else {
        if (cleanConvId) {
          store.setTerminalConversationId(cleanConvId);
        }
        if (typeof siteTerminal.ensureSession === 'function') {
          await siteTerminal.ensureSession({
            conversationId: cleanConvId,
            ...(cols !== undefined ? { cols } : {}),
            ...(rows !== undefined ? { rows } : {}),
          });
        }
      }

      const status = typeof siteTerminal.getStatus === 'function'
        ? await siteTerminal.getStatus()
        : { running: false, sessionName: 'trainmon_site_ai', paneCommand: null, conversationId: null, clients: 0 };
      if (status?.conversationId && status.conversationId !== store.getTerminalConversationId()) {
        store.setTerminalConversationId(status.conversationId);
        commitStateChange({ hint: { type: 'assistant_state' } });
      }

      return sendJson(res, 200, {
        ok: true,
        action,
        ...(status || {}),
        savedConversationId: store.getTerminalConversationId(),
      });
    }

    // POST /api/assistant/terminal/paste-image — paste an image into the live agy PTY tmux terminal
    if (method === 'POST' && pathname === '/api/assistant/terminal/paste-image') {
      const body = await readJsonBody(req, MAX_IMAGE_JSON_BODY_BYTES);
      const rawMimeType = typeof body.mimeType === 'string' ? body.mimeType.trim() : '';
      if (!rawMimeType) {
        return sendJson(res, 400, { ok: false, error: 'mimeType must be a non-empty string' });
      }
      const { mimeType: normalizedMime } = normalizeImageMimeType(rawMimeType);

      if (typeof body.dataBase64 !== 'string' || !body.dataBase64.trim()) {
        return sendJson(res, 400, { ok: false, error: 'dataBase64 must be a non-empty string' });
      }

      let rawBase64 = body.dataBase64.trim();
      const dataUrlMatch = rawBase64.match(/^data:[^,]*;base64,(.*)$/is);
      if (dataUrlMatch) {
        rawBase64 = dataUrlMatch[1];
      }
      const cleanedBase64 = rawBase64.replace(/\s+/g, '');
      if (
        !cleanedBase64
        || cleanedBase64.length % 4 === 1
        || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedBase64)
      ) {
        return sendJson(res, 400, { ok: false, error: 'dataBase64 is not valid base64' });
      }

      const estimatedBytes = Math.floor((cleanedBase64.length * 3) / 4);
      if (estimatedBytes > MAX_PASTE_IMAGE_BYTES + 16) {
        return sendJson(res, 413, { ok: false, error: 'Image payload exceeds maximum size of 24 MiB' });
      }

      const bytes = Buffer.from(cleanedBase64, 'base64');
      if (bytes.length === 0) {
        return sendJson(res, 400, { ok: false, error: 'Image payload cannot be empty' });
      }
      if (bytes.length > MAX_PASTE_IMAGE_BYTES) {
        return sendJson(res, 413, { ok: false, error: 'Image payload exceeds maximum size of 24 MiB' });
      }

      if (typeof siteTerminal.pasteImage !== 'function') {
        return sendJson(res, 500, { ok: false, error: 'Terminal image paste is not supported' });
      }

      const result = await siteTerminal.pasteImage(bytes, normalizedMime);
      return sendJson(res, 200, {
        ok: true,
        mode: result?.mode,
        path: result?.path,
      });
    }

    // POST /api/assistant/restart — restart Training Pulse backend via detached scripts/start.sh restart
    if (method === 'POST' && pathname === '/api/assistant/restart') {
      sendJson(res, 200, { ok: true, restarting: true });
      const restartTimer = setTimeout(() => {
        if (typeof opts.onRestart === 'function') {
          try {
            opts.onRestart();
          } catch {
            // Ignore hook errors
          }
          return;
        }
        try {
          const child = spawn('bash', [path.join(PROJECT_ROOT, 'scripts', 'start.sh'), 'restart'], {
            cwd: PROJECT_ROOT,
            env: process.env,
            detached: true,
            stdio: 'ignore',
          });
          child.unref();
        } catch {
          // Ignore spawn errors
        }
      }, 250);
      restartTimer.unref?.();
      return;
    }

    return sendJson(res, 404, { ok: false, error: `API endpoint not found: ${method} ${pathname}` });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    if (pathname.startsWith('/api/')) {
      handleApi(req, res, pathname, url).catch((err) => {
        if (res.headersSent) {
          try {
            res.end();
          } catch {
            // Ignore
          }
          return;
        }
        const statusCode = Number(err?.statusCode) || (err instanceof Error && /must be|required|cannot be empty/i.test(err.message) ? 400 : 500);
        if (statusCode === 413) {
          res.setHeader('Connection', 'close');
        }
        sendJson(res, statusCode, { ok: false, error: err?.message || 'Internal Server Error' });
      });
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res, pathname, url.searchParams);
      return;
    }

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      pathname = '/';
    }
    if (pathname === '/api/assistant/terminal/ws' && typeof siteTerminal.handleUpgrade === 'function') {
      try {
        siteTerminal.handleUpgrade(req, socket, head);
      } catch {
        try {
          socket.write('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
          socket.destroy();
        } catch {
          // Ignore
        }
      }
      return;
    }
    try {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
    } catch {
      // Ignore
    }
  });

  startTimers();

  return {
    server,
    store,
    telemetry,
    queryStatus,
    buildFullState,
    getStateRev: () => stateRev,
    getBootId: () => bootId,
    refreshHostTelemetry,
    refreshAllTelemetry,
    checkAutoQueries,
    checkEventDrivenQueries,
    listen(port = Number(process.env.PORT || 3800), host = process.env.HOST || '0.0.0.0') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address();
          resolve(addr);
        });
      });
    },
    close() {
      closed = true;
      if (telemetryTimer) clearInterval(telemetryTimer);
      if (autoQueryTimer) clearInterval(autoQueryTimer);
      if (alertTimer) clearInterval(alertTimer);
      if (sseHeartbeatTimer) clearInterval(sseHeartbeatTimer);
      telemetryTimer = null;
      autoQueryTimer = null;
      alertTimer = null;
      sseHeartbeatTimer = null;

      if (assistantRunState.active || siteAssistant.isRunning?.()) {
        try {
          Promise.resolve(siteAssistant.cancel?.()).catch(() => {});
        } catch {
          // Ignore cancel error during close
        }
      }

      try {
        Promise.resolve(siteTerminal.shutdown?.()).catch(() => {});
      } catch {
        // Ignore terminal shutdown error during close
      }

      for (const client of Array.from(sseClients)) {
        client.writer.close();
      }
      sseClients.clear();

      return new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
    },
  };
}

const isMain = Boolean(
  process.argv[1] && path.resolve(process.argv[1]) === __filename,
);

if (isMain) {
  const host = process.env.HOST || '0.0.0.0';
  const port = Number(process.env.PORT || 3800);
  const app = createAppServer();

  app
    .listen(port, host)
    .then((addr) => {
      const bindHost = typeof addr === 'object' && addr ? addr.address : host;
      const bindPort = typeof addr === 'object' && addr ? addr.port : port;
      console.log(`[training-pulse] Listening on http://${bindHost}:${bindPort}`);
    })
    .catch((err) => {
      console.error('[training-pulse] Failed to start server:', err);
      process.exit(1);
    });

  const shutdown = (signal) => {
    console.log(`[training-pulse] Received ${signal}, shutting down...`);
    app
      .close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
