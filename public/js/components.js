import {
  escapeHtml,
  escapeAttr,
  renderSafeMarkdown,
  getReportParsed,
  parseIsoMs,
  formatCountdown,
  formatExactClock,
  formatRelativeAge,
  formatDurationShort,
  formatGiB,
  buildTmuxAttachCommand,
} from './api.js';
import {
  resolveStageTimeline,
  computeLiveStagePct,
  comparePanesByCudaAsc,
} from './gantt.js';
import { t, getLang, localizeBackendMessage } from './i18n.js';
import {
  MIN_TERMINAL_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  formatFontSizeLabel,
  formatActiveModifiersLabel,
  hasActiveModifiers,
} from './terminal_helpers.js';
export { comparePanesByCudaAsc };

const CLOSE_SVG =
  '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

const SPARKLE_SVG =
  '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.5l1.6 4.4L14 7.5l-4.4 1.6L8 13.5l-1.6-4.4L2 7.5l4.4-1.6L8 1.5Z"/></svg>';

const RELOAD_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65"/><path d="M13.5 2.5v2.75h-2.75"/></svg>';

const BOLT_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 1.5L3.5 9H8l-1 5.5L12.5 7H8l1-5.5Z"/></svg>';

const TERMINAL_SVG =
  '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.75" y="2.5" width="12.5" height="11" rx="1.75"/><path d="M4.5 6.25L7 8.5 4.5 10.75M8.25 10.75h3"/></svg>';

const WIDE_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 3.5H2.5v3M10.5 3.5h3v3M5.5 12.5H2.5v-3M10.5 12.5h3v-3"/></svg>';

const FULLSCREEN_ENTER_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/></svg>';

const FULLSCREEN_EXIT_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5"/></svg>';

const MOON_SM_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 10.2A5.5 5.5 0 0 1 5.8 2.8a5.5 5.5 0 1 0 7.4 7.4Z"/></svg>';

const SUN_SM_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="3"/><path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.58 3.58l1.06 1.06M11.36 11.36l1.06 1.06M12.42 3.58l-1.06 1.06M4.64 11.36l-1.06 1.06"/></svg>';

const BACK_ARROW_SVG =
  '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.5 3.5L6 8l4.5 4.5"/><path d="M6.25 8H13"/></svg>';

const MORE_DOTS_SVG =
  '<svg class="icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.25" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.75" cy="8" r="1.25"/></svg>';

const MINUS_SVG =
  '<svg class="icon-xs" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M3.5 8h9"/></svg>';

const PLUS_SVG =
  '<svg class="icon-xs" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9"/></svg>';

const ARROW_UP_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 12.5V3.5M4.25 7.25L8 3.5l3.75 3.75"/></svg>';

const ARROW_DOWN_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3.5v9M4.25 8.75L8 12.5l3.75-3.75"/></svg>';

const ARROW_LEFT_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.5 8h-9M7.25 4.25L3.5 8l3.75 3.75"/></svg>';

const ARROW_RIGHT_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8h9M8.75 4.25L12.5 8l-3.75 3.75"/></svg>';

const RETURN_KEY_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.75 4v3.25a2 2 0 0 1-2 2H3.5"/><path d="M6.25 6.5L3.5 9.25 6.25 12"/></svg>';

const KEYBOARD_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="3.5" width="13" height="9" rx="1.6"/><path d="M4 6.5h.5M6.5 6.5h.5M9 6.5h.5M11.5 6.5h.5M4.5 9.75h7"/></svg>';

const TEXT_SELECT_SVG =
  '<svg class="icon-xs" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 3h7M8 3v10M4.5 13h7"/></svg>';

const IMAGE_PLUS_SVG =
  '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.6"/><circle cx="5.75" cy="6.25" r="1"/><path d="M2.5 11.25l3.25-3 2.5 2.25 2-1.75 3.25 2.5"/></svg>';

const COPY_BTN_SVG =
  '<svg class="icon-xs" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="8.5" rx="1.4"/><path d="M10.5 5.5V3.6A1.1 1.1 0 0 0 9.4 2.5H4.1A1.1 1.1 0 0 0 3 3.6v6.8a1.1 1.1 0 0 0 1.1 1.1H5.5"/></svg>';

const SCROLL_BOTTOM_SVG =
  '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v9.5M4 8.75L8 12.75l4-4"/></svg>';

const CHEVRON_DOWN_SVG =
  '<svg class="ui-accordion-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';

const TRACE_ICON_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="4" cy="4" r="1.75"/><circle cx="12" cy="8" r="1.75"/><circle cx="4" cy="12" r="1.75"/><path d="M5.75 4.5l4.5 2.75M10.25 8.75l-4.5 2.75"/></svg>';

const CODE_ICON_SVG =
  '<svg class="icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 4.5L2.25 8l3.25 3.5M10.5 4.5L13.75 8l-3.25 3.5M9 3.25L7 12.75"/></svg>';

const CHEVRONS_LEFT_SVG =
  '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.5 4L6.5 8l4 4M6.5 4L2.5 8l4 4"/></svg>';

const CHEVRONS_RIGHT_SVG =
  '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 4l4 4-4 4M9.5 4l4 4-4 4"/></svg>';

const DRAG_GRIP_SVG =
  '<svg class="toc-grip-icon" viewBox="0 0 12 16" fill="currentColor" aria-hidden="true"><circle cx="4" cy="4" r="1.1"/><circle cx="8" cy="4" r="1.1"/><circle cx="4" cy="8" r="1.1"/><circle cx="8" cy="8" r="1.1"/><circle cx="4" cy="12" r="1.1"/><circle cx="8" cy="12" r="1.1"/></svg>';

const STATUS_STYLE = {
  running: { cls: 'pill-ok', dot: 'dot-ok' },
  waiting_human: { cls: 'pill-warn', dot: 'dot-warn' },
  queued: { cls: 'pill-info', dot: 'dot-info' },
  completed: { cls: 'pill-accent', dot: 'dot-ok' },
  paused: { cls: 'pill-neutral', dot: 'dot-muted' },
  failed: { cls: 'pill-danger', dot: 'dot-danger' },
  idle: { cls: 'pill-neutral', dot: 'dot-muted' },
};

function getStatusMeta(status) {
  const style = STATUS_STYLE[status];
  if (!style) return null;
  return { ...style, label: t(`status.${status}`) };
}

function getStageLabel(status) {
  const keys = new Set(['done', 'running', 'pending', 'blocked', 'failed', 'skipped']);
  return keys.has(status) ? t(`stage.${status}`) : String(status || '');
}

export const AUTO_QUERY_OPTIONS = [
  { value: 0 },
  { value: 60 },
  { value: 120 },
  { value: 240 },
];

function getAutoQueryOptionsLocalized() {
  return [
    {
      value: 0,
      shortLabel: t('autoQuery.manualShort'),
      label: t('autoQuery.manualLabel'),
      menuLabel: t('autoQuery.manualMenu'),
      hint: t('autoQuery.manualHint'),
    },
    {
      value: 60,
      shortLabel: '1h',
      label: t('autoQuery.h1Label'),
      menuLabel: t('autoQuery.h1Menu'),
      hint: t('autoQuery.scheduledHint'),
    },
    {
      value: 120,
      shortLabel: '2h',
      label: t('autoQuery.h2Label'),
      menuLabel: t('autoQuery.h2Menu'),
      hint: t('autoQuery.scheduledHint'),
    },
    {
      value: 240,
      shortLabel: '4h',
      label: t('autoQuery.h4Label'),
      menuLabel: t('autoQuery.h4Menu'),
      hint: t('autoQuery.scheduledHint'),
    },
  ];
}

const CLOCK_SM_SVG =
  '<svg class="ui-select-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.75"/><path d="M8 4.75V8l2.2 1.3"/></svg>';
const SELECT_CHEVRON_SVG =
  '<svg class="ui-select-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.25 6.25L8 10l3.75-3.75"/></svg>';
const CHECK_SM_SVG =
  '<svg class="ui-select-check-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5"/></svg>';
const COPY_SM_SVG =
  '<svg class="gpu-proc-copy-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="8.5" rx="1.4"/><path d="M10.5 5.5V3.6A1.1 1.1 0 0 0 9.4 2.5H4.1A1.1 1.1 0 0 0 3 3.6v6.8a1.1 1.1 0 0 0 1.1 1.1H5.5"/></svg>';

export function getAutoQueryOption(value) {
  const num = Number(value) || 0;
  const opts = getAutoQueryOptionsLocalized();
  return opts.find((o) => o.value === num) || opts[0];
}

export function renderAutoQueryMenuHtml(currentValue = 0) {
  const currentNum = Number(currentValue) || 0;
  const opts = getAutoQueryOptionsLocalized();
  const itemsHtml = opts.map((opt, idx) => {
    const selected = opt.value === currentNum;
    return `
      <button type="button"
              class="ui-select-option ${selected ? 'is-selected' : ''}"
              role="option"
              aria-selected="${selected ? 'true' : 'false'}"
              data-action="select-auto-query-option"
              data-value="${opt.value}"
              data-option-index="${idx}"
              tabindex="-1">
        <span class="ui-select-opt-main">
          <span class="ui-select-opt-label">${escapeHtml(opt.menuLabel)}</span>
          <span class="ui-select-opt-hint">${escapeHtml(opt.hint)}</span>
        </span>
        <span class="ui-select-opt-check" aria-hidden="true">${CHECK_SM_SVG}</span>
      </button>
    `;
  }).join('');
  return `
    <div class="ui-select-menu-head">${escapeHtml(t('autoQuery.header'))}</div>
    <div class="ui-select-menu-list">${itemsHtml}</div>
  `;
}

function getContextSourceLabel(key, rawFallback) {
  const keys = new Set(['pane', 'transcript', 'swarm', 'siblings', 'gpu']);
  return keys.has(key) ? t(`ctx.${key}`) : rawFallback;
}

function formatMetaTooltip(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const parts = [];
  if (meta.engine) parts.push(t('ctx.engine', { v: meta.engine }));
  if (meta.model) parts.push(t('ctx.model', { v: meta.model }));
  if (Number.isFinite(meta.transcriptTurns) && meta.transcriptTurns > 0) {
    parts.push(t('ctx.turns', { n: meta.transcriptTurns }));
  }
  if (Number.isFinite(meta.swarmPosts) && meta.swarmPosts > 0) {
    parts.push(t('ctx.swarmPosts', { n: meta.swarmPosts }));
  }
  if (Array.isArray(meta.siblingPanes) && meta.siblingPanes.length > 0) {
    parts.push(t('ctx.siblingsList', { list: meta.siblingPanes.join(', ') }));
  }
  return parts.join(' · ');
}

function getContextSourceLabels(meta) {
  const raw = Array.isArray(meta?.sources) ? meta.sources : [];
  const seen = new Set();
  const labels = [];
  for (const s of raw) {
    const key = String(s || '').trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    labels.push(getContextSourceLabel(key, s));
  }
  return labels;
}

function renderReportModePill(mode, compact = false) {
  if (mode === 'live') {
    const title = escapeAttr(t('common.liveRecordTitle'));
    const label = escapeHtml(t('common.liveRecord'));
    return compact
      ? `<span class="mode-badge-sm" title="${title}">${label}</span>`
      : `<span class="pill pill-neutral" title="${title}">${label}</span>`;
  }
  return '';
}

function findPaneTelemetry(state, host, target, paneKey) {
  const hostTel = state?.telemetry?.[host];
  if (!hostTel || !Array.isArray(hostTel.panes)) return null;
  return (
    hostTel.panes.find((p) => p.paneKey === paneKey) ||
    hostTel.panes.find((p) => p.target === target) ||
    null
  );
}

function getReportTimestampIso(parsed, envelope = null, alert = null) {
  return (
    parsed?.reported_at ||
    envelope?.finishedAt ||
    envelope?.updatedAt ||
    alert?.createdAt ||
    null
  );
}

export function isInterventionHandled(iState, etaIso, reportedAtIso = null) {
  if (!iState || iState.status !== 'handled') return false;
  if (iState.forEtaIso && etaIso) {
    return iState.forEtaIso === etaIso;
  }
  const updatedMs = parseIsoMs(iState.updatedAt);
  if (updatedMs === null) return false;
  const reportedMs = parseIsoMs(reportedAtIso);
  if (reportedMs === null) return true;
  return updatedMs >= reportedMs - 5000;
}

function isInterventionSnoozed(iState, nowMs) {
  if (!iState || iState.status !== 'snoozed') return false;
  const until = parseIsoMs(iState.snoozeUntil);
  return until !== null && until > nowMs;
}

export function isTaskCompleted(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  const stages = Array.isArray(parsed.stages) ? parsed.stages : [];
  if (stages.length > 0) {
    const allStagesDone = stages.every(
      (s) => s && (s.status === 'done' || s.status === 'skipped')
    );
    if (!allStagesDone) return false;
    return parsed.status !== 'running' && parsed.status !== 'failed';
  }
  return parsed.status === 'completed';
}

export function getEffectiveStatus(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const raw = parsed.status || null;
  if (raw !== 'completed') return raw;
  const stages = Array.isArray(parsed.stages) ? parsed.stages : [];
  if (stages.length === 0) return 'completed';
  if (stages.some((s) => s?.status === 'running')) return 'running';
  if (stages.some((s) => s?.status === 'failed')) return 'failed';
  if (stages.some((s) => s?.status === 'blocked')) return 'waiting_human';
  if (stages.some((s) => s?.status === 'pending')) {
    if (parsed.auto_supervision?.has_timer_or_cron) return 'queued';
    if (stages.some((s) => s?.status === 'pending' && (s.start_iso || s.eta_iso))) {
      return 'queued';
    }
    if (parsed.human_intervention?.needed) return 'waiting_human';
    return 'queued';
  }
  return 'completed';
}

function getEffectiveOverallPct(parsed) {
  const raw = parsed?.overall_progress_pct;
  if (!Number.isFinite(raw)) return null;
  const stages = Array.isArray(parsed?.stages) ? parsed.stages : [];
  if (stages.length > 0 && !isTaskCompleted(parsed) && raw >= 100) {
    const sum = stages.reduce((acc, s) => {
      if (!s) return acc;
      if (s.status === 'done' || s.status === 'skipped') return acc + 100;
      if (Number.isFinite(s.progress_pct)) {
        return acc + Math.max(0, Math.min(100, s.progress_pct));
      }
      return acc;
    }, 0);
    return Math.min(99, Math.round(sum / stages.length));
  }
  return Math.max(0, Math.min(100, Math.round(raw)));
}

function getSanitizedOverallEtaIso(parsed, reportTsMs = null) {
  if (!parsed || typeof parsed !== 'object') return null;
  const effectiveStatus = getEffectiveStatus(parsed);
  const stages = Array.isArray(parsed.stages) ? parsed.stages : [];
  const rawOverallEtaIso = parsed.overall_eta_iso || null;
  const rawOverallEtaMs = parseIsoMs(rawOverallEtaIso);

  if (
    effectiveStatus !== 'running' &&
    effectiveStatus !== 'queued' &&
    effectiveStatus !== 'waiting_human'
  ) {
    return rawOverallEtaIso;
  }

  const activeStages = stages.filter(
    (s) => s && (s.status === 'running' || s.status === 'pending' || s.status === 'blocked')
  );

  let maxActiveEtaIso = null;
  let maxActiveEtaMs = null;
  for (const s of activeStages) {
    const ms = parseIsoMs(s.eta_iso);
    if (ms !== null && (maxActiveEtaMs === null || ms > maxActiveEtaMs)) {
      maxActiveEtaMs = ms;
      maxActiveEtaIso = s.eta_iso;
    }
  }
  if (maxActiveEtaMs !== null && (rawOverallEtaMs === null || maxActiveEtaMs > rawOverallEtaMs)) {
    return maxActiveEtaIso;
  }

  const hasUnknownActiveStageEta = activeStages.some((s) => !s.eta_iso);
  if (
    rawOverallEtaMs !== null &&
    reportTsMs !== null &&
    rawOverallEtaMs <= reportTsMs &&
    hasUnknownActiveStageEta
  ) {
    return null;
  }

  return rawOverallEtaIso;
}

function getCompletedEtaIso(parsed, envelope) {
  const stages = Array.isArray(parsed?.stages) ? parsed.stages : [];
  let lastDoneEta = null;
  for (let i = stages.length - 1; i >= 0; i--) {
    if (stages[i]?.status === 'done' && stages[i]?.eta_iso) {
      lastDoneEta = stages[i].eta_iso;
      break;
    }
  }
  return (
    lastDoneEta ||
    parsed?.overall_eta_iso ||
    parsed?.reported_at ||
    envelope?.finishedAt ||
    null
  );
}

export function getStageHumanTagState(stage, stageIdx, stages, parsed, iState, reportTs = null) {
  if (!stage || !stage.needs_human_after) return null;
  const stStatus = stage.status || 'pending';
  if (stStatus === 'skipped') return null;

  const hi = parsed?.human_intervention || null;
  const laterProgressed = stages
    .slice(stageIdx + 1)
    .some((s) => s && (s.status === 'running' || s.status === 'done'));

  if (stStatus === 'done' && laterProgressed) {
    return {
      state: 'done',
      shortText: t('stageHuman.doneShort'),
      longText: t('stageHuman.doneLong'),
      title: t('stageHuman.doneTitle'),
    };
  }

  const matchesHiStage = Boolean(
    hi &&
      ((hi.stage_id && stage.id && hi.stage_id === stage.id) ||
        (!hi.stage_id && stStatus === 'done') ||
        (hi.eta_iso && stage.eta_iso && hi.eta_iso === stage.eta_iso))
  );
  const stageEtaHandled = Boolean(
    stage.eta_iso && isInterventionHandled(iState, stage.eta_iso, reportTs)
  );
  const hiTargetHandled = Boolean(
    matchesHiStage && isInterventionHandled(iState, hi?.eta_iso || stage.eta_iso || null, reportTs)
  );
  const completedTask = isTaskCompleted(parsed);
  const completedEta = completedTask ? getCompletedEtaIso(parsed, null) : null;
  const completedTaskHandled = Boolean(
    completedTask &&
      stStatus === 'done' &&
      (isInterventionHandled(iState, completedEta, reportTs) ||
        Boolean(hi?.eta_iso && isInterventionHandled(iState, hi.eta_iso, reportTs)))
  );

  const isOtherFuturePendingStage =
    stStatus === 'pending' &&
    Boolean(hi?.stage_id && stage.id && hi.stage_id !== stage.id);

  if (
    !isOtherFuturePendingStage &&
    (hiTargetHandled || completedTaskHandled || (stStatus !== 'pending' && stageEtaHandled))
  ) {
    return {
      state: 'handled',
      shortText: t('stageHuman.handledShort'),
      longText: t('stageHuman.handledLong'),
      title: t('stageHuman.handledTitle'),
    };
  }

  const isNow =
    stStatus === 'done' &&
    (Boolean(hi?.needed) || getEffectiveStatus(parsed) === 'waiting_human');
  if (isNow) {
    return {
      state: 'now',
      shortText: t('stageHuman.nowShort'),
      longText: t('stageHuman.nowLong'),
      title: t('stageHuman.nowTitle'),
    };
  }

  return {
    state: 'planned',
    shortText: t('stageHuman.plannedShort'),
    longText: t('stageHuman.plannedLong'),
    title: t('stageHuman.plannedTitle'),
  };
}

const URGENT_TYPE_ORDER = {
  task_failed: 0,
  host_down: 1,
  intervention: 2,
  completed: 3,
  completion: 4,
};

function mergeUrgentByPane(items) {
  const groups = new Map();
  for (const item of items) {
    const key = item.paneKey
      ? item.paneKey
      : `${item.host || 'unknown'}::${item.type || 'alert'}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }

  const merged = [];
  for (const [groupKey, group] of groups.entries()) {
    group.sort((a, b) => {
      const ao = URGENT_TYPE_ORDER[a.type] ?? 9;
      const bo = URGENT_TYPE_ORDER[b.type] ?? 9;
      if (ao !== bo) return ao - bo;
      return (a.priority ?? 9) - (b.priority ?? 9);
    });

    const primary = group[0];
    const badges = [];
    const seenTypes = new Set();
    for (const g of group) {
      if (seenTypes.has(g.type)) continue;
      seenTypes.add(g.type);
      badges.push({
        type: g.type,
        label: g.badge,
        cls: g.badgeCls,
      });
    }
    const types = badges.map((b) => b.type);

    const interventionItem = group.find((g) => g.type === 'intervention') || null;
    const completedItem = group.find((g) => g.type === 'completed') || null;

    // Prefer intervention ETA when present; otherwise soonest valid ETA
    let bestEtaIso = null;
    let bestEtaMs = null;
    if (interventionItem && interventionItem.etaIso && interventionItem.etaMs !== null) {
      bestEtaIso = interventionItem.etaIso;
      bestEtaMs = interventionItem.etaMs;
    } else {
      for (const g of group) {
        if (g.etaIso && g.etaMs !== null && (bestEtaMs === null || g.etaMs < bestEtaMs)) {
          bestEtaIso = g.etaIso;
          bestEtaMs = g.etaMs;
        }
      }
    }

    const severity = group.some((g) => g.severity === 'critical')
      ? 'critical'
      : group.some((g) => g.severity === 'warn')
        ? 'warn'
        : group.some((g) => g.severity === 'completed')
          ? 'completed'
          : 'completion';

    const bestReason = group.find((g) => g.reason)?.reason || primary.reason || '';
    const decisionOptions =
      interventionItem?.decisionOptions?.length > 0
        ? interventionItem.decisionOptions
        : group.find((g) => Array.isArray(g.decisionOptions) && g.decisionOptions.length > 0)
            ?.decisionOptions || [];

    merged.push({
      ...primary,
      id: groupKey,
      types,
      badges,
      priority: Math.min(...group.map((g) => g.priority)),
      severity,
      etaIso: bestEtaIso,
      etaMs: bestEtaMs,
      completedAtIso: completedItem?.etaIso || null,
      reason: bestReason,
      decisionOptions,
      handled: interventionItem ? Boolean(interventionItem.handled) : Boolean(primary.handled),
      snoozed: interventionItem ? Boolean(interventionItem.snoozed) : Boolean(primary.snoozed),
      handledAt: group.find((g) => g.handledAt)?.handledAt || primary.handledAt || null,
      note: group.find((g) => g.note)?.note || primary.note || '',
      snoozeUntil: interventionItem?.snoozeUntil || primary.snoozeUntil || null,
    });
  }

  return merged;
}

export function buildUrgentItems(state, nowMs = Date.now()) {
  const pinned = state?.config?.pinnedPanes || [];
  const pinMap = new Map(pinned.map((p) => [p.paneKey, p]));
  const reports = state?.reports || {};
  const iStates = state?.interventionStates || {};
  const alerts = Array.isArray(state?.alerts) ? state.alerts : [];
  const backendHandled = Array.isArray(state?.handledAlerts) ? state.handledAlerts : [];
  const leadMs = (state?.config?.alertLeadMinutes || 60) * 60 * 1000;

  const active = [];
  const muted = [];
  const seenKey = new Set();
  const seenMutedKey = new Set();

  // 1. Ingest backend active alerts first (task_failed, host_down, intervention, completed, completion)
  for (const al of alerts) {
    const type = al.type || 'intervention';
    // Do not show scary false-alarm gpu_drop OOM alerts for idle GPUs
    if (type === 'gpu_drop') continue;

    const paneKey = al.paneKey || '';
    const host = al.host || pinMap.get(paneKey)?.host || '';
    const target = al.target || pinMap.get(paneKey)?.target || '';
    const pin = pinMap.get(paneKey);
    const envelope = paneKey ? reports[paneKey] : null;
    const parsed = envelope ? getReportParsed(envelope) : null;
    const reportTs = getReportTimestampIso(parsed, envelope, al);
    const taskName = parsed?.task_name || al.taskName || pin?.label || al.title || target || host;

    const dedupe = `${type}::${paneKey || host}`;
    if (seenKey.has(dedupe)) continue;
    seenKey.add(dedupe);

    if (type === 'task_failed') {
      active.push({
        id: al.id || dedupe,
        type: 'task_failed',
        priority: 0,
        severity: 'critical',
        badge: t('queue.badgeFailed'),
        badgeCls: 'pill-danger',
        paneKey,
        host,
        target,
        taskName,
        etaIso: null,
        etaMs: null,
        reason: localizeBackendMessage(al.message || al.reason || parsed?.risks_or_notes || parsed?.summary, 'queue.reasonFailedFallback'),
        decisionOptions: [],
        handled: false,
        snoozed: false,
      });
    } else if (type === 'host_down') {
      active.push({
        id: al.id || dedupe,
        type: 'host_down',
        priority: 1,
        severity: 'critical',
        badge: t('queue.badgeHostDown'),
        badgeCls: 'pill-danger',
        paneKey: '',
        host,
        target: '',
        taskName: t('queue.hostUnreachable', { host }),
        etaIso: null,
        etaMs: null,
        reason: localizeBackendMessage(al.message || al.error || state?.telemetry?.[host]?.error, 'queue.reasonHostDownFallback'),
        decisionOptions: [],
        handled: false,
        snoozed: false,
      });
    } else if (type === 'intervention') {
      const hi = parsed?.human_intervention || {};
      const etaIso = al.etaIso || hi.eta_iso || null;
      const etaMs = parseIsoMs(etaIso);
      const iState = iStates[paneKey];
      const completedIso = isTaskCompleted(parsed) ? getCompletedEtaIso(parsed, envelope) : null;
      const handled =
        isInterventionHandled(iState, etaIso, reportTs) ||
        Boolean(completedIso && isInterventionHandled(iState, completedIso, reportTs));
      const snoozed = isInterventionSnoozed(iState, nowMs);
      const effectiveStatus = getEffectiveStatus(parsed);
      const overdue = etaMs !== null ? etaMs <= nowMs : hi.urgency === 'now';
      const isNowUrgent =
        overdue || hi.urgency === 'now' || (!etaIso && effectiveStatus === 'waiting_human');

      const item = {
        id: al.id || dedupe,
        type: 'intervention',
        priority: isNowUrgent ? 2 : 3,
        severity: isNowUrgent ? 'critical' : 'warn',
        badge: t('queue.badgeIntervention'),
        badgeCls: isNowUrgent ? 'pill-danger' : 'pill-warn',
        paneKey,
        host,
        target,
        taskName,
        etaIso,
        etaMs,
        reason: localizeBackendMessage(al.reason || al.message || hi.reason, 'queue.reasonInterventionFallback'),
        decisionOptions: Array.isArray(al.decisionOptions)
          ? al.decisionOptions
          : Array.isArray(hi.decision_options)
            ? hi.decision_options
            : [],
        handled,
        snoozed,
        handledAt: iState?.updatedAt || null,
        note: iState?.note || '',
        snoozeUntil: iState?.snoozeUntil || null,
      };
      if (handled || snoozed) {
        seenMutedKey.add(dedupe);
        muted.push(item);
      } else {
        active.push(item);
      }
    } else if (type === 'completed') {
      if (parsed && !isTaskCompleted(parsed)) continue;
      const etaIso = al.etaIso || getCompletedEtaIso(parsed, envelope);
      const etaMs = parseIsoMs(etaIso);
      const iState = iStates[paneKey];
      const hiEtaIso = parsed?.human_intervention?.eta_iso || null;
      const handled =
        isInterventionHandled(iState, etaIso, reportTs) ||
        Boolean(hiEtaIso && isInterventionHandled(iState, hiEtaIso, reportTs));
      const snoozed = isInterventionSnoozed(iState, nowMs);

      const item = {
        id: al.id || dedupe,
        type: 'completed',
        priority: 3.5,
        severity: 'completed',
        badge: t('queue.badgeCompleted'),
        badgeCls: 'pill-ok urgent-badge is-completed',
        paneKey,
        host,
        target,
        taskName,
        etaIso,
        etaMs,
        reason: localizeBackendMessage(al.message || parsed?.summary, 'queue.reasonCompletedFallback'),
        decisionOptions: [],
        handled,
        snoozed,
        handledAt: iState?.updatedAt || null,
        note: iState?.note || '',
        snoozeUntil: iState?.snoozeUntil || null,
      };
      if (handled || snoozed) {
        seenMutedKey.add(dedupe);
        muted.push(item);
      } else {
        active.push(item);
      }
    } else if (type === 'completion') {
      if (isTaskCompleted(parsed)) continue;
      const etaIso = al.etaIso || getSanitizedOverallEtaIso(parsed, parseIsoMs(reportTs));
      const etaMs = parseIsoMs(etaIso);
      const iState = iStates[paneKey];
      const hiEtaIso = parsed?.human_intervention?.eta_iso || null;
      const handled =
        isInterventionHandled(iState, etaIso, reportTs) ||
        Boolean(hiEtaIso && isInterventionHandled(iState, hiEtaIso, reportTs));
      const snoozed = isInterventionSnoozed(iState, nowMs);
      const item = {
        id: al.id || dedupe,
        type: 'completion',
        priority: 4,
        severity: 'completion',
        badge: t('queue.badgeCompletion'),
        badgeCls: 'pill-info',
        paneKey,
        host,
        target,
        taskName,
        etaIso,
        etaMs,
        reason: localizeBackendMessage(al.message || parsed?.summary, 'queue.reasonCompletionFallback'),
        decisionOptions: [],
        handled,
        snoozed,
        handledAt: iState?.updatedAt || null,
        note: iState?.note || '',
        snoozeUntil: iState?.snoozeUntil || null,
      };
      if (handled || snoozed) {
        seenMutedKey.add(dedupe);
        muted.push(item);
      } else {
        active.push(item);
      }
    }
  }

  // 2. Also surface confirmed task_failed, human_intervention.needed, or all-completed tasks
  for (const pin of pinned) {
    const envelope = reports[pin.paneKey];
    const parsed = getReportParsed(envelope);
    if (!parsed) continue;
    const reportTs = getReportTimestampIso(parsed, envelope);
    const reportTsMs = parseIsoMs(reportTs);
    const effectiveStatus = getEffectiveStatus(parsed);
    const completed = isTaskCompleted(parsed);

    if (effectiveStatus === 'failed') {
      const dedupe = `task_failed::${pin.paneKey}`;
      if (!seenKey.has(dedupe)) {
        seenKey.add(dedupe);
        active.push({
          id: dedupe,
          type: 'task_failed',
          priority: 0,
          severity: 'critical',
          badge: t('queue.badgeFailed'),
          badgeCls: 'pill-danger',
          paneKey: pin.paneKey,
          host: pin.host,
          target: pin.target,
          taskName: parsed.task_name || pin.label || pin.target,
          etaIso: null,
          etaMs: null,
          reason: parsed.risks_or_notes || parsed.summary || t('queue.reasonFailedDetailFallback'),
          decisionOptions: [],
          handled: false,
          snoozed: false,
        });
      }
    }
    const hi = parsed.human_intervention;
    if (hi?.needed) {
      const dedupe = `intervention::${pin.paneKey}`;
      if (!seenKey.has(dedupe)) {
        seenKey.add(dedupe);
        const etaIso = hi.eta_iso || null;
        const etaMs = parseIsoMs(etaIso);
        const iState = iStates[pin.paneKey];
        const completedIso = completed ? getCompletedEtaIso(parsed, envelope) : null;
        const handled =
          isInterventionHandled(iState, etaIso, reportTs) ||
          Boolean(completedIso && isInterventionHandled(iState, completedIso, reportTs));
        const snoozed = isInterventionSnoozed(iState, nowMs);
        const overdue = etaMs !== null ? etaMs <= nowMs : hi.urgency === 'now';
        const isNowUrgent =
          overdue || hi.urgency === 'now' || (!etaIso && effectiveStatus === 'waiting_human');
        const isImminent =
          isNowUrgent || (etaMs !== null && etaMs - nowMs <= leadMs);

        const item = {
          id: dedupe,
          type: 'intervention',
          priority: isNowUrgent ? 2 : 3,
          severity: isImminent ? (isNowUrgent ? 'critical' : 'warn') : 'warn',
          badge: t('queue.badgeIntervention'),
          badgeCls: isNowUrgent ? 'pill-danger' : 'pill-warn',
          paneKey: pin.paneKey,
          host: pin.host,
          target: pin.target,
          taskName: parsed.task_name || pin.label || pin.target,
          etaIso,
          etaMs,
          reason: hi.reason || t('queue.reasonInterventionStageFallback'),
          decisionOptions: Array.isArray(hi.decision_options) ? hi.decision_options : [],
          handled,
          snoozed,
          handledAt: iState?.updatedAt || null,
          note: iState?.note || '',
          snoozeUntil: iState?.snoozeUntil || null,
        };
        if (handled || snoozed) {
          seenMutedKey.add(dedupe);
          muted.push(item);
        } else {
          active.push(item);
        }
      }
    }

    // All-completed task check (fallback if backend hasn't emitted yet)
    if (completed) {
      const dedupe = `completed::${pin.paneKey}`;
      if (!seenKey.has(dedupe)) {
        seenKey.add(dedupe);
        const etaIso = getCompletedEtaIso(parsed, envelope);
        const etaMs = parseIsoMs(etaIso);
        const iState = iStates[pin.paneKey];
        const hiEtaIso = hi?.eta_iso || null;
        const handled =
          isInterventionHandled(iState, etaIso, reportTs) ||
          Boolean(hiEtaIso && isInterventionHandled(iState, hiEtaIso, reportTs));
        const snoozed = isInterventionSnoozed(iState, nowMs);
        const item = {
          id: dedupe,
          type: 'completed',
          priority: 3.5,
          severity: 'completed',
          badge: t('queue.badgeCompleted'),
          badgeCls: 'pill-ok urgent-badge is-completed',
          paneKey: pin.paneKey,
          host: pin.host,
          target: pin.target,
          taskName: parsed.task_name || pin.label || pin.target,
          etaIso,
          etaMs,
          reason: parsed.summary || t('queue.reasonCompletedFallback'),
          decisionOptions: [],
          handled,
          snoozed,
          handledAt: iState?.updatedAt || null,
          note: iState?.note || '',
          snoozeUntil: iState?.snoozeUntil || null,
        };
        if (handled || snoozed) {
          seenMutedKey.add(dedupe);
          muted.push(item);
        } else {
          active.push(item);
        }
      }
    }

    // Imminent completion check (only for still-running tasks)
    const effectiveOverallEtaIso = getSanitizedOverallEtaIso(parsed, reportTsMs);
    const overallEtaMs = parseIsoMs(effectiveOverallEtaIso);
    if (
      !completed &&
      effectiveStatus === 'running' &&
      overallEtaMs !== null &&
      overallEtaMs - nowMs <= leadMs &&
      overallEtaMs - nowMs >= -30 * 60 * 1000
    ) {
      const dedupe = `completion::${pin.paneKey}`;
      if (!seenKey.has(dedupe)) {
        seenKey.add(dedupe);
        const iState = iStates[pin.paneKey];
        const hiEtaIso = hi?.eta_iso || null;
        const handled =
          isInterventionHandled(iState, effectiveOverallEtaIso, reportTs) ||
          Boolean(hiEtaIso && isInterventionHandled(iState, hiEtaIso, reportTs));
        const snoozed = isInterventionSnoozed(iState, nowMs);
        const item = {
          id: dedupe,
          type: 'completion',
          priority: 4,
          severity: 'completion',
          badge: t('queue.badgeCompletion'),
          badgeCls: 'pill-info',
          paneKey: pin.paneKey,
          host: pin.host,
          target: pin.target,
          taskName: parsed.task_name || pin.label || pin.target,
          etaIso: effectiveOverallEtaIso,
          etaMs: overallEtaMs,
          reason: parsed.summary || t('queue.reasonCompletionShortFallback'),
          decisionOptions: [],
          handled,
          snoozed,
          handledAt: iState?.updatedAt || null,
          note: iState?.note || '',
          snoozeUntil: iState?.snoozeUntil || null,
        };
        if (handled || snoozed) {
          seenMutedKey.add(dedupe);
          muted.push(item);
        } else {
          active.push(item);
        }
      }
    }
  }

  // 3. Ingest backend handledAlerts cleanly into Handled tab
  for (const al of backendHandled) {
    const type = al.type || 'intervention';
    const paneKey = al.paneKey || '';
    const host = al.host || pinMap.get(paneKey)?.host || '';
    const target = al.target || pinMap.get(paneKey)?.target || '';
    const dedupe = `${type}::${paneKey || host}`;
    if (seenMutedKey.has(dedupe) || seenKey.has(dedupe)) continue;

    const pin = pinMap.get(paneKey);
    const parsed = paneKey ? getReportParsed(reports[paneKey]) : null;
    if (type === 'completed' && parsed && !isTaskCompleted(parsed)) continue;
    seenMutedKey.add(dedupe);
    const taskName = parsed?.task_name || al.taskName || pin?.label || localizeBackendMessage(al.title) || target || host;
    const etaIso = al.etaIso || null;
    const etaMs = parseIsoMs(etaIso);
    const isCompletedType = type === 'completed';
    const isCompletionType = type === 'completion';

    muted.push({
      id: al.id || `handled::${dedupe}`,
      type,
      priority: isCompletedType ? 3.5 : isCompletionType ? 4 : 3,
      severity: isCompletedType ? 'completed' : isCompletionType ? 'completion' : 'warn',
      badge: isCompletedType
        ? t('queue.badgeCompleted')
        : isCompletionType
          ? t('queue.badgeCompletion')
          : t('queue.badgeIntervention'),
      badgeCls: isCompletedType
        ? 'pill-ok urgent-badge is-completed'
        : isCompletionType
          ? 'pill-info'
          : 'pill-warn',
      paneKey,
      host,
      target,
      taskName,
      etaIso,
      etaMs,
      reason: localizeBackendMessage(al.message || al.reason || parsed?.summary || ''),
      decisionOptions: [],
      handled: true,
      snoozed: false,
      handledAt: al.handledAt || iStates[paneKey]?.updatedAt || null,
      note: al.note || al.handledNote || iStates[paneKey]?.note || '',
      snoozeUntil: null,
    });
  }

  const sorter = (a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    const aMs = a.etaMs ?? Number.MAX_SAFE_INTEGER;
    const bMs = b.etaMs ?? Number.MAX_SAFE_INTEGER;
    return aMs - bMs;
  };
  const handledSorter = (a, b) => {
    const aMs = parseIsoMs(a.handledAt) ?? 0;
    const bMs = parseIsoMs(b.handledAt) ?? 0;
    if (aMs !== bMs) return bMs - aMs;
    return sorter(a, b);
  };
  const mergedActive = mergeUrgentByPane(active).sort(sorter);
  const mergedMuted = mergeUrgentByPane(muted).sort(handledSorter);

  return { active: mergedActive, muted: mergedMuted };
}

export function computeKpis(state, nowMs = Date.now()) {
  const servers = (state?.config?.servers || []).filter((s) => s.enabled !== false);
  const telemetry = state?.telemetry || {};
  let onlineServers = 0;
  let totalGpus = 0;
  let activeGpus = 0;
  let latestCollectedMs = null;

  for (const srv of servers) {
    const t = telemetry[srv.host];
    if (!t) continue;
    if (t.reachable) onlineServers++;
    const cMs = parseIsoMs(t.collectedAt);
    if (cMs !== null && (latestCollectedMs === null || cMs > latestCollectedMs)) {
      latestCollectedMs = cMs;
    }
    if (Array.isArray(t.gpus)) {
      totalGpus += t.gpus.length;
      for (const g of t.gpus) {
        if ((g.utilPct || 0) >= 10 || (g.memUsedMiB || 0) >= 2000) {
          activeGpus++;
        }
      }
    }
  }

  const { active: urgentActive } = buildUrgentItems(state, nowMs);
  const pendingInterventions = urgentActive.filter((u) => {
    const ts = Array.isArray(u.types) ? u.types : [u.type];
    return ts.includes('intervention') || ts.includes('task_failed');
  }).length;
  const hasCritical = urgentActive.some((u) => u.severity === 'critical');

  return {
    onlineServers,
    totalServers: servers.length,
    activeGpus,
    totalGpus,
    trackedTasks: (state?.config?.pinnedPanes || []).length,
    pendingInterventions,
    hasCritical,
    latestCollectedMs,
  };
}

// ============================================================================
// Left Collapsible Priority Queue Sidebar (#62)
// ============================================================================

export function buildUrgentSidebarParts(
  state,
  { queueTab = 'pending', highlightedPaneKey = null, collapsed = false } = {},
  nowMs = Date.now()
) {
  const { active, muted } = buildUrgentItems(state, nowMs);
  const isHandledTab = queueTab === 'handled';
  const activeTabKey = isHandledTab ? 'handled' : 'pending';
  const itemsToRender = isHandledTab ? muted : active;
  const hasCritical = active.some((a) => a.severity === 'critical');
  const hasWarn = active.some((a) => a.severity === 'warn');
  const countPillCls = hasCritical
    ? 'pill-danger'
    : hasWarn
      ? 'pill-warn'
      : 'pill-ok';

  const headDotCls = hasCritical ? 'dot-danger' : hasWarn ? 'dot-warn' : 'dot-ok';

  const bodyHtml =
    itemsToRender.length === 0
      ? isHandledTab
        ? `
          <div class="sidebar-empty">
            <div class="sidebar-empty-row">
              <span class="status-dot dot-muted"></span>
              <span>${escapeHtml(t('queue.emptyHandled'))}</span>
            </div>
            <span class="field-hint">${escapeHtml(t('queue.emptyHandledHint'))}</span>
          </div>
        `
        : `
          <div class="sidebar-empty">
            <div class="sidebar-empty-row">
              <span class="status-dot dot-ok"></span>
              <span>${escapeHtml(t('queue.emptyPending'))}</span>
            </div>
            <span class="field-hint">${escapeHtml(t('queue.emptyPendingHint'))}</span>
          </div>
        `
      : `<div class="sidebar-list">
          ${itemsToRender
            .map((item) => {
              const types = Array.isArray(item.types) ? item.types : [item.type];
              const isPureCompleted =
                types.includes('completed') &&
                !types.includes('intervention') &&
                !types.includes('task_failed') &&
                !types.includes('host_down');
              const isClickable = Boolean(item.paneKey);
              const isSelected = Boolean(
                isClickable && highlightedPaneKey && item.paneKey === highlightedPaneKey
              );
              const rowCls = [
                'priority-item',
                'urgent-row',
                !isHandledTab && item.severity === 'critical' ? 'is-critical' : '',
                !isHandledTab && item.severity === 'warn' ? 'is-warn' : '',
                !isHandledTab && isPureCompleted ? 'is-completed' : '',
                !isHandledTab && item.severity === 'completion' ? 'is-completion' : '',
                isHandledTab || item.handled || item.snoozed ? 'is-handled' : '',
                isClickable ? 'is-clickable' : '',
                isSelected ? 'is-selected' : '',
              ]
                .filter(Boolean)
                .join(' ');

              let timeLeftHtml = `<span class="pitem-countdown">${escapeHtml(t('queue.attentionNeeded'))}</span>`;
              let clockHtml = '';
              if (isHandledTab) {
                const doneTimeIso = item.snoozed
                  ? item.snoozeUntil || item.handledAt || item.etaIso
                  : item.handledAt || item.etaIso;
                timeLeftHtml = `<span class="pitem-handled-tag ${item.snoozed ? 'is-snoozed' : ''}">${escapeHtml(item.snoozed ? t('queue.snoozedUntil') : t('queue.handledTag'))}</span>`;
                if (doneTimeIso) {
                  clockHtml = `<span class="pitem-clock">${escapeHtml(formatExactClock(doneTimeIso, nowMs))}</span>`;
                }
              } else if (isPureCompleted) {
                timeLeftHtml = `<span class="pitem-countdown is-completed-text">${escapeHtml(t('queue.badgeCompleted'))}</span>`;
                if (item.etaIso) {
                  clockHtml = `<span class="pitem-clock">${escapeHtml(formatExactClock(item.etaIso, nowMs))}</span>`;
                }
              } else if (item.etaIso) {
                const cd = formatCountdown(item.etaIso, nowMs);
                timeLeftHtml = `<span class="pitem-countdown" data-countdown-iso="${escapeAttr(item.etaIso)}">${escapeHtml(cd.text)}</span>`;
                clockHtml = `<span class="pitem-clock">${escapeHtml(formatExactClock(item.etaIso, nowMs))}</span>`;
              } else if (item.type === 'task_failed') {
                timeLeftHtml = `<span class="pitem-countdown">${escapeHtml(t('queue.failedStatus'))}</span>`;
              } else if (item.type === 'host_down') {
                timeLeftHtml = `<span class="pitem-countdown">${escapeHtml(t('queue.sshOfflineStatus'))}</span>`;
              }

              const badges =
                Array.isArray(item.badges) && item.badges.length > 0
                  ? item.badges
                  : [{ type: item.type, label: item.badge, cls: item.badgeCls }];
              const badgeTooltip = badges.map((b) => b.label).join(' · ');
              const visibleBadges = badges.slice(0, 2);
              const extraCount = badges.length - visibleBadges.length;
              const badgesHtml = [
                ...visibleBadges.map(
                  (b) =>
                    `<span class="pill ${b.cls} pitem-badge" title="${escapeAttr(badgeTooltip)}">${escapeHtml(b.label)}</span>`
                ),
                ...(extraCount > 0
                  ? [
                      `<span class="pill pill-neutral pitem-badge-extra" title="${escapeAttr(badgeTooltip)}">+${extraCount}</span>`,
                    ]
                  : []),
              ].join('');

              let actionsHtml = '';
              if (types.includes('host_down') && !item.paneKey) {
                actionsHtml = `<button type="button" class="btn btn-secondary btn-sm pitem-detail-btn" data-action="refresh-host" data-host="${escapeAttr(item.host)}">${escapeHtml(t('common.retry'))}</button>`;
              } else if (item.paneKey) {
                const canAck =
                  isHandledTab ||
                  types.includes('intervention') ||
                  types.includes('completed') ||
                  types.includes('completion');
                const ackAction = isHandledTab ? 'open' : 'handled';
                const ackLabel = isHandledTab ? t('queue.ackOpen') : t('queue.ackHandled');
                const ackTitle = isHandledTab ? t('queue.ackOpenTitle') : t('queue.ackHandledTitle');
                actionsHtml = `
                  <div class="pitem-actions">
                    ${
                      canAck
                        ? `<button type="button" class="btn btn-secondary btn-sm pitem-ack-btn" data-action="queue-ack" data-queue-ack="${ackAction}" data-pane-key="${escapeAttr(item.paneKey)}" title="${escapeAttr(ackTitle)}">${escapeHtml(ackLabel)}</button>`
                        : ''
                    }
                    <button type="button" class="btn btn-ghost btn-sm pitem-detail-btn" data-action="open-drawer" data-pane-key="${escapeAttr(item.paneKey)}" data-focus-intervention="1" title="${escapeAttr(t('queue.detailTitle'))}">${escapeHtml(t('common.details'))}</button>
                  </div>
                `;
              }

              const itemTitle = [
                `${item.taskName}${item.target ? ` (${item.target})` : ''}`,
                item.reason ? t('queue.tipReason', { text: item.reason }) : '',
                item.note ? t('queue.tipNote', { text: item.note }) : '',
                isClickable ? t('queue.tipClickFocus') : '',
              ]
                .filter(Boolean)
                .join('\n');

              const rowInteractiveAttrs = isClickable
                ? ` data-urgent-pane="${escapeAttr(item.paneKey)}" data-urgent-eta="${escapeAttr(item.etaIso || '')}" role="button" tabindex="0" aria-pressed="${isSelected ? 'true' : 'false'}" title="${escapeAttr(itemTitle)}"`
                : ` title="${escapeAttr(itemTitle)}"`;

              return `
                <div class="${rowCls}"${rowInteractiveAttrs}>
                  <div class="pitem-top">
                    <div class="pitem-badges">${badgesHtml}</div>
                    <span class="host-tag pitem-host" title="${escapeAttr(item.host)}">${escapeHtml(item.host)}</span>
                  </div>
                  <div class="pitem-name" title="${escapeAttr(`${item.taskName}${item.target ? ` (${item.target})` : ''}`)}">${escapeHtml(item.taskName)}</div>
                  <div class="pitem-bottom">
                    <div class="pitem-time">
                      ${timeLeftHtml}
                      ${clockHtml}
                    </div>
                    ${actionsHtml}
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>`;

  return {
    activeCount: active.length,
    mutedCount: muted.length,
    isHandledTab,
    activeTabKey,
    countPillCls,
    headDotCls,
    collapsed,
    bodyHtml,
  };
}

export function renderUrgentStrip(
  state,
  { queueTab = 'pending', highlightedPaneKey = null, collapsed = false } = {},
  nowMs = Date.now()
) {
  const parts = buildUrgentSidebarParts(
    state,
    { queueTab, highlightedPaneKey, collapsed },
    nowMs
  );

  const collapsedRailHtml = `
    <div class="sidebar-collapsed-rail" data-action="toggle-sidebar" role="button" tabindex="${collapsed ? '0' : '-1'}" aria-hidden="${collapsed ? 'false' : 'true'}" title="${escapeAttr(t('queue.expand'))}" aria-label="${escapeAttr(t('queue.expand'))}">
      <button type="button" class="btn btn-icon-ghost sidebar-toggle-btn" data-action="toggle-sidebar" tabindex="${collapsed ? '0' : '-1'}" title="${escapeAttr(t('queue.expand'))}" aria-label="${escapeAttr(t('queue.expand'))}">${CHEVRONS_RIGHT_SVG}</button>
      <span class="pill ${parts.countPillCls} sidebar-rail-count tabular-nums" data-urgent-rail-count>${parts.activeCount}</span>
      <span class="sidebar-rail-label">${escapeHtml(t('queue.title'))}</span>
    </div>
  `;

  const tabsHtml = `
    <div class="queue-tabs-shell">
      <div class="queue-tabs-bar" role="tablist" aria-label="${escapeAttr(t('queue.tabsAria'))}" data-active-tab="${parts.activeTabKey}">
        <span class="queue-tab-thumb" aria-hidden="true"></span>
        <button type="button"
                class="queue-tab-btn ${!parts.isHandledTab ? 'is-active' : ''}"
                role="tab"
                aria-selected="${!parts.isHandledTab ? 'true' : 'false'}"
                data-action="queue-switch-tab"
                data-queue-tab="pending">
          <span>${escapeHtml(t('queue.tabPending'))}</span>
          <span class="queue-tab-count mono tabular-nums" data-count-tab="pending">${parts.activeCount}</span>
        </button>
        <button type="button"
                class="queue-tab-btn ${parts.isHandledTab ? 'is-active' : ''}"
                role="tab"
                aria-selected="${parts.isHandledTab ? 'true' : 'false'}"
                data-action="queue-switch-tab"
                data-queue-tab="handled">
          <span>${escapeHtml(t('queue.tabHandled'))}</span>
          <span class="queue-tab-count mono tabular-nums" data-count-tab="handled">${parts.mutedCount}</span>
        </button>
      </div>
    </div>
  `;

  return `
    <div class="sidebar-expanded-inner" aria-hidden="${collapsed ? 'true' : 'false'}">
      <div class="sidebar-header">
        <div class="sidebar-header-left">
          <span class="status-dot ${parts.headDotCls}" data-urgent-head-dot></span>
          <span class="band-title">${escapeHtml(t('queue.title'))}</span>
          <span class="pill ${parts.countPillCls} tabular-nums" data-urgent-head-count>${parts.activeCount}</span>
        </div>
        <button type="button" class="btn btn-icon-ghost sidebar-toggle-btn" data-action="toggle-sidebar" title="${escapeAttr(t('queue.collapse'))}" aria-label="${escapeAttr(t('queue.collapse'))}">${CHEVRONS_LEFT_SVG}</button>
      </div>
      ${tabsHtml}
      <div class="sidebar-body" id="urgent-sidebar-body">${parts.bodyHtml}</div>
    </div>
    ${collapsedRailHtml}
  `;
}

// ============================================================================
// Right Collapsible Server Directory / TOC Sidebar (#66)
// ============================================================================

export function renderServerToc(
  state,
  {
    collapsed = false,
    activeSectionId = 'gantt-section',
  } = {}
) {
  const servers = (state?.config?.servers || []).filter((s) => s.enabled !== false);
  const pinnedAll = state?.config?.pinnedPanes || [];
  const telemetry = state?.telemetry || {};

  const collapsedRailHtml = `
    <div class="toc-collapsed-rail" aria-hidden="${collapsed ? 'false' : 'true'}">
      <div class="toc-rail" data-action="toggle-toc" role="button" tabindex="${collapsed ? '0' : '-1'}" title="${escapeAttr(t('toc.expand'))}" aria-label="${escapeAttr(t('toc.expand'))}">
        <button type="button" class="btn btn-icon-ghost toc-toggle-btn" data-action="toggle-toc" tabindex="${collapsed ? '0' : '-1'}" title="${escapeAttr(t('toc.expand'))}" aria-label="${escapeAttr(t('toc.expand'))}">${CHEVRONS_LEFT_SVG}</button>
        <span class="pill pill-neutral toc-rail-count tabular-nums">${servers.length}</span>
        <span class="toc-rail-label">${escapeHtml(t('toc.title'))}</span>
      </div>
    </div>
  `;

  const serverItemsHtml = servers
    .map((srv) => {
      const host = srv.host;
      const targetId = `server-sec-${host}`;
      const isActive = activeSectionId === targetId;
      const tel = telemetry[host];
      const reachable = tel ? Boolean(tel.reachable) : null;
      const dotCls =
        reachable === true ? 'dot-ok' : reachable === false ? 'dot-danger' : 'dot-muted';

      const taskCount = pinnedAll.filter((p) => p.host === host).length;
      const gpus = Array.isArray(tel?.gpus) ? tel.gpus : [];
      const activeGpus = gpus.filter(
        (g) => (g.utilPct || 0) >= 10 || (g.memUsedMiB || 0) >= 2000
      ).length;
      const metaText =
        taskCount > 0
          ? t('toc.taskShort', { n: taskCount })
          : gpus.length > 0
            ? `${activeGpus}/${gpus.length}G`
            : t('toc.taskShort', { n: 0 });
      const tip = t('toc.serverTip', {
        host,
        labelPart: srv.label && srv.label !== host ? ` (${srv.label})` : '',
        tasks: taskCount,
        gpuPart: gpus.length > 0 ? t('toc.serverTipGpu', { active: activeGpus, total: gpus.length }) : '',
      });

      return `
        <div class="toc-item toc-server-item ${isActive ? 'is-active' : ''}"
             draggable="true"
             data-toc-host="${escapeAttr(host)}"
             data-target-id="${escapeAttr(targetId)}"
             role="button"
             tabindex="0"
             title="${escapeAttr(tip)}">
          <span class="toc-grip" aria-hidden="true">${DRAG_GRIP_SVG}</span>
          <span class="status-dot ${dotCls}"></span>
          <span class="toc-host mono truncate">${escapeHtml(host)}</span>
          <span class="toc-meta tabular-nums">${escapeHtml(metaText)}</span>
        </div>
      `;
    })
    .join('');

  return `
    <div class="toc-expanded-inner" aria-hidden="${collapsed ? 'true' : 'false'}">
      <div class="toc-header">
        <span class="toc-title">${escapeHtml(t('toc.title'))}</span>
        <button type="button" class="btn btn-icon-ghost toc-toggle-btn" data-action="toggle-toc" title="${escapeAttr(t('toc.collapse'))}" aria-label="${escapeAttr(t('toc.collapse'))}">${CHEVRONS_RIGHT_SVG}</button>
      </div>
      <nav class="toc-nav" aria-label="${escapeAttr(t('toc.navAria'))}">
        <button type="button" class="toc-item toc-anchor-item ${activeSectionId === 'gantt-section' ? 'is-active' : ''}" data-action="toc-jump" data-target-id="gantt-section">
          <span class="status-dot dot-info"></span>
          <span class="truncate">${escapeHtml(t('toc.timeline'))}</span>
        </button>
        <div class="toc-divider">
          <span>${escapeHtml(t('toc.serversHeading'))}</span>
          <span class="toc-hint">${escapeHtml(t('toc.dragHint'))}</span>
        </div>
        <div class="toc-server-list" id="toc-server-list">
          ${serverItemsHtml || `<div class="field-hint" style="padding:6px 8px">${escapeHtml(t('toc.empty'))}</div>`}
        </div>
      </nav>
    </div>
    ${collapsedRailHtml}
  `;
}

// ============================================================================
// Built-in Webpage Manager Live agy PTY Web Terminal Drawer
// Agent-Monitor-grade edge-to-edge terminal visuals, compact toolbar & mobile UX
// ============================================================================

function renderTerminalZoomPillHtml({
  fontSize = 13,
  editingFontSize = false,
  fontDraft = '',
} = {}) {
  const sizeLabel = formatFontSizeLabel(fontSize);
  const canDec = Number(fontSize) > MIN_TERMINAL_FONT_SIZE;
  const canInc = Number(fontSize) < MAX_TERMINAL_FONT_SIZE;
  const triggerTitle = t('assistant.fontSizeTriggerTitle', {
    min: MIN_TERMINAL_FONT_SIZE,
    max: MAX_TERMINAL_FONT_SIZE,
  });
  const centerHtml = editingFontSize
    ? `<input type="text"
              inputmode="decimal"
              class="term-font-input mono tabular-nums"
              data-font-size-input="true"
              value="${escapeAttr(fontDraft || sizeLabel)}"
              aria-label="${escapeAttr(t('assistant.fontSizeInputAria'))}"
              placeholder="${escapeAttr(sizeLabel)}">`
    : `<button type="button"
               class="term-font-trigger mono tabular-nums"
               data-action="assistant-font-edit"
               data-font-size-trigger="true"
               title="${escapeAttr(triggerTitle)}"
               aria-label="${escapeAttr(t('assistant.fontSizeTriggerAria', { size: sizeLabel }))}">${escapeHtml(sizeLabel)}px</button>`;

  return `
    <div class="term-zoom-pill" role="group" aria-label="${escapeAttr(t('assistant.zoomGroupAria'))}">
      <button type="button"
              class="term-zoom-btn"
              data-action="assistant-font-dec"
              ${canDec ? '' : 'disabled'}
              title="${escapeAttr(t('assistant.zoomOutTitle'))}"
              aria-label="${escapeAttr(t('assistant.zoomOutAria'))}">${MINUS_SVG}</button>
      ${centerHtml}
      <button type="button"
              class="term-zoom-btn"
              data-action="assistant-font-inc"
              ${canInc ? '' : 'disabled'}
              title="${escapeAttr(t('assistant.zoomInTitle'))}"
              aria-label="${escapeAttr(t('assistant.zoomInAria'))}">${PLUS_SVG}</button>
    </div>
  `;
}

export function renderAssistantTerminalHeader(
  {
    wsStatus = 'idle',
    wsDetail = '',
    conversationId = null,
    sessionName = 'trainmon_site_ai',
    showResumePicker = false,
    localConversations = [],
    resumeInput = '',
    isWide = false,
    isFullscreen = false,
    termTheme = 'dark',
    fontSize = 13,
    editingFontSize = false,
    fontDraft = '',
    dims = { cols: 100, rows: 36 },
    showMobileMenu = false,
    busyAction = '',
  } = {},
  nowMs = Date.now()
) {
  const statusMap = {
    connected: { label: t('assistant.statusConnected'), dot: 'dot-ok', cls: 'is-connected' },
    connecting: { label: t('assistant.statusConnecting'), dot: 'dot-warn', cls: 'is-connecting' },
    disconnected: { label: t('assistant.statusDisconnected'), dot: 'dot-danger', cls: 'is-disconnected' },
    idle: { label: t('assistant.statusIdle'), dot: 'dot-muted', cls: '' },
  };
  const st = statusMap[wsStatus] || statusMap.idle;
  const statusTitle = t('assistant.statusTitle', {
    label: st.label,
    detail: wsDetail ? ` (${wsDetail})` : '',
    session: sessionName,
  });

  const isDarkTerm = termTheme !== 'light';
  const cols = Number(dims?.cols) || 100;
  const rows = Number(dims?.rows) || 36;
  const dimsText = `${cols}×${rows}`;
  const mobileDimsText = `${t('assistant.colsShort', { cols })} · ${dimsText}`;

  const convPillHtml = conversationId
    ? `<button type="button" class="chip-btn term-uuid-pill" data-action="copy-text" data-text="${escapeAttr(conversationId)}" title="${escapeAttr(t('assistant.copyUuidTitle', { id: conversationId }))}">agy: ${escapeHtml(conversationId.slice(0, 8))}</button>`
    : `<span class="pill pill-neutral term-uuid-placeholder" title="${escapeAttr(t('assistant.uuidPendingTitle'))}">${escapeHtml(t('assistant.uuidPending'))}</span>`;

  const localOptsHtml = [
    `<option value="">${escapeHtml(t('assistant.selectLocalConv'))}</option>`,
    ...(Array.isArray(localConversations) ? localConversations : []).map((c) => {
      const cid = c.conversationId || c.id || '';
      const shortId = cid.slice(0, 8);
      const title = localizeBackendMessage(c.title) || shortId;
      const age = c.updatedAt ? ` · ${formatRelativeAge(c.updatedAt, nowMs)}` : '';
      return `<option value="${escapeAttr(cid)}">${escapeHtml(`${title} (${shortId}${age})`)}</option>`;
    }),
  ].join('');

  const resumePickerHtml = showResumePicker
    ? `
      <div class="assistant-resume-panel">
        ${
          Array.isArray(localConversations) && localConversations.length > 0
            ? `<select class="select select-sm" id="assistant-local-conv-select" style="width:100%">${localOptsHtml}</select>`
            : `<div class="field-hint">${escapeHtml(t('assistant.noLocalConv'))}</div>`
        }
        <div class="form-row">
          <input type="text" class="input mono" id="assistant-resume-uuid" style="flex:1;min-width:0;height:26px;font-size:11px" value="${escapeAttr(resumeInput)}" placeholder="${escapeAttr(t('assistant.uuidPlaceholder'))}">
          <button type="button" class="btn btn-primary btn-sm" data-action="assistant-term-resume" ${busyAction ? 'disabled' : ''}>${escapeHtml(t('assistant.resumeAndRestart'))}</button>
        </div>
      </div>
    `
    : '';

  const zoomPillHtml = renderTerminalZoomPillHtml({ fontSize, editingFontSize, fontDraft });

  const mobileMenuHtml = showMobileMenu
    ? `
      <div class="term-mobile-menu" id="assistant-mobile-menu" role="menu">
        <button type="button" class="term-mobile-menu-item mono" role="menuitem" data-action="assistant-term-model" ${busyAction ? 'disabled' : ''}>
          <span>/model</span>
        </button>
        <button type="button" class="term-mobile-menu-item" role="menuitem" data-action="assistant-term-new" ${busyAction ? 'disabled' : ''}>
          <span>${escapeHtml(t('assistant.newAgy'))}</span>
        </button>
        <button type="button" class="term-mobile-menu-item ${showResumePicker ? 'is-active' : ''}" role="menuitem" data-action="assistant-toggle-resume" ${busyAction ? 'disabled' : ''}>
          <span>${escapeHtml(t('assistant.resumeId'))}</span>
        </button>
        <div class="term-mobile-menu-sep" role="separator"></div>
        <button type="button" class="term-mobile-menu-item" role="menuitem" data-action="assistant-toggle-term-theme">
          ${isDarkTerm ? MOON_SM_SVG : SUN_SM_SVG}
          <span>${escapeHtml(isDarkTerm ? t('assistant.darkTerm') : t('assistant.lightTerm'))}</span>
        </button>
        <button type="button" class="term-mobile-menu-item ${isFullscreen ? 'is-active' : ''}" role="menuitem" data-action="assistant-toggle-fullscreen">
          ${isFullscreen ? FULLSCREEN_EXIT_SVG : FULLSCREEN_ENTER_SVG}
          <span>${escapeHtml(isFullscreen ? t('assistant.exitFullscreen') : t('assistant.fullscreen'))}</span>
        </button>
        <div class="term-mobile-menu-sep" role="separator"></div>
        <button type="button" class="term-mobile-menu-item" role="menuitem" data-action="assistant-reload-page">
          ${RELOAD_SVG}
          <span>${escapeHtml(t('assistant.reloadPage'))}</span>
        </button>
        <button type="button" class="term-mobile-menu-item is-warn" role="menuitem" data-action="assistant-restart-reload">
          ${BOLT_SVG}
          <span>${escapeHtml(t('assistant.restartService'))}</span>
        </button>
      </div>
    `
    : '';

  return `
    <!-- Desktop Compact Header + Action Strip -->
    <div class="term-header-desktop">
      <div class="assistant-header-top">
        <div class="assistant-header-left">
          <span class="term-status-dot-wrap ${st.cls}" id="site-terminal-status" title="${escapeAttr(statusTitle)}">
            <span class="status-dot ${st.dot}"></span>
          </span>
          <h2 class="assistant-title">${escapeHtml(t('assistant.title'))}</h2>
          <span class="term-dims-inline mono tabular-nums" data-term-dims="true" title="${escapeAttr(statusTitle)}">${escapeHtml(dimsText)}</span>
        </div>
        <div class="assistant-header-right">
          ${zoomPillHtml}
          <button type="button"
                  class="term-hdr-btn ${isDarkTerm ? 'is-active' : ''}"
                  data-action="assistant-toggle-term-theme"
                  title="${escapeAttr(isDarkTerm ? t('assistant.darkTermTitle') : t('assistant.lightTermTitle'))}"
                  aria-label="${escapeAttr(isDarkTerm ? t('assistant.darkTerm') : t('assistant.lightTerm'))}">
            ${isDarkTerm ? MOON_SM_SVG : SUN_SM_SVG}
            <span class="term-hdr-label">${escapeHtml(isDarkTerm ? t('assistant.darkTerm') : t('assistant.lightTerm'))}</span>
          </button>
          <button type="button"
                  class="term-hdr-btn"
                  data-action="assistant-term-reconnect"
                  ${busyAction ? 'disabled' : ''}
                  title="${escapeAttr(t('assistant.reconnectTitle'))}"
                  aria-label="${escapeAttr(t('assistant.reconnect'))}">
            ${RELOAD_SVG}
            <span class="term-hdr-label">${escapeHtml(t('assistant.reconnect'))}</span>
          </button>
          ${
            isFullscreen
              ? ''
              : `<button type="button"
                         class="term-hdr-btn ${isWide ? 'is-active' : ''}"
                         data-action="assistant-toggle-wide"
                         title="${escapeAttr(isWide ? t('assistant.modeNormalTitle') : t('assistant.modeWideTitle'))}"
                         aria-label="${escapeAttr(isWide ? t('assistant.modeNormal') : t('assistant.modeWide'))}">
                   ${WIDE_SVG}
                   <span class="term-hdr-label">${escapeHtml(isWide ? t('assistant.modeNormal') : t('assistant.modeWide'))}</span>
                 </button>`
          }
          <button type="button"
                  class="term-hdr-btn ${isFullscreen ? 'is-active' : ''}"
                  data-action="assistant-toggle-fullscreen"
                  title="${escapeAttr(isFullscreen ? t('assistant.exitFullscreen') : t('assistant.fullscreen'))}"
                  aria-label="${escapeAttr(isFullscreen ? t('assistant.exitFullscreen') : t('assistant.fullscreen'))}">
            ${isFullscreen ? FULLSCREEN_EXIT_SVG : FULLSCREEN_ENTER_SVG}
            <span class="term-hdr-label">${escapeHtml(isFullscreen ? t('assistant.exitFullscreen') : t('assistant.fullscreen'))}</span>
          </button>
          <button type="button"
                  class="term-hdr-icon-btn"
                  data-action="close-assistant-drawer"
                  title="${escapeAttr(t('assistant.closeTitle'))}"
                  aria-label="${escapeAttr(t('assistant.closeAria'))}">${CLOSE_SVG}</button>
        </div>
      </div>

      <div class="assistant-term-toolbar">
        <div class="assistant-term-toolbar-group">
          <button type="button" class="term-action-btn is-accent mono" data-action="assistant-term-model" title="${escapeAttr(t('assistant.modelTitle'))}" ${busyAction ? 'disabled' : ''}>/model</button>
          <button type="button" class="term-action-btn" data-action="assistant-term-new" title="${escapeAttr(t('assistant.newAgyTitle'))}" ${busyAction ? 'disabled' : ''}>${escapeHtml(t('assistant.newAgy'))}</button>
          <button type="button" class="term-action-btn ${showResumePicker ? 'is-accent' : ''}" data-action="assistant-toggle-resume" title="${escapeAttr(t('assistant.resumeIdTitle'))}" ${busyAction ? 'disabled' : ''}>${escapeHtml(t('assistant.resumeId'))}</button>
          ${convPillHtml}
        </div>
        <div class="assistant-term-toolbar-group">
          <button type="button" class="term-action-btn" data-action="assistant-reload-page" title="${escapeAttr(t('assistant.reloadPageTitle'))}">${RELOAD_SVG}<span>${escapeHtml(t('assistant.reloadPage'))}</span></button>
          <button type="button" class="term-action-btn is-warn" data-action="assistant-restart-reload" title="${escapeAttr(t('assistant.restartServiceTitle'))}">${BOLT_SVG}<span>${escapeHtml(t('assistant.restartService'))}</span></button>
        </div>
      </div>
    </div>

    <!-- Mobile Compact 1-Row Header + Thin Terminal Sub-bar -->
    <div class="term-header-mobile">
      ${
        isFullscreen
          ? ''
          : `<div class="term-mobile-topbar">
               <div class="term-mobile-topbar-left">
                 <button type="button"
                         class="term-mobile-icon-btn"
                         data-action="close-assistant-drawer"
                         title="${escapeAttr(t('assistant.closeTitle'))}"
                         aria-label="${escapeAttr(t('assistant.backAria'))}">${BACK_ARROW_SVG}</button>
                 <span class="term-status-dot-wrap ${st.cls}" title="${escapeAttr(statusTitle)}">
                   <span class="status-dot ${st.dot}"></span>
                 </span>
                 <h2 class="term-mobile-title truncate">${escapeHtml(t('assistant.title'))}</h2>
               </div>
               <div class="term-mobile-topbar-right">
                 <button type="button"
                         class="term-mobile-icon-btn ${showMobileMenu ? 'is-active' : ''}"
                         data-action="assistant-toggle-mobile-menu"
                         aria-haspopup="menu"
                         aria-expanded="${showMobileMenu ? 'true' : 'false'}"
                         title="${escapeAttr(t('assistant.moreActions'))}"
                         aria-label="${escapeAttr(t('assistant.moreActions'))}">${MORE_DOTS_SVG}</button>
               </div>
               ${mobileMenuHtml}
             </div>`
      }
      <div class="term-mobile-subbar">
        <div class="term-mobile-subbar-left">
          ${
            isFullscreen
              ? `<button type="button"
                         class="term-mobile-sub-icon-btn"
                         data-action="close-assistant-drawer"
                         title="${escapeAttr(t('assistant.closeTitle'))}"
                         aria-label="${escapeAttr(t('assistant.backAria'))}">${BACK_ARROW_SVG}</button>
                 <span class="term-status-dot-wrap ${st.cls}" title="${escapeAttr(statusTitle)}">
                   <span class="status-dot ${st.dot}"></span>
                 </span>`
              : ''
          }
          <span class="term-mobile-dims mono tabular-nums" data-term-dims-mobile="true">${escapeHtml(mobileDimsText)}</span>
        </div>
        <div class="term-mobile-subbar-right">
          ${zoomPillHtml}
          <button type="button"
                  class="term-mobile-sub-icon-btn"
                  data-action="assistant-term-reconnect"
                  ${busyAction ? 'disabled' : ''}
                  title="${escapeAttr(t('assistant.reconnectTitle'))}"
                  aria-label="${escapeAttr(t('assistant.reconnect'))}">${RELOAD_SVG}</button>
          <button type="button"
                  class="term-mobile-sub-pill ${isFullscreen ? 'is-active' : ''}"
                  data-action="assistant-toggle-fullscreen"
                  title="${escapeAttr(isFullscreen ? t('assistant.exitFullscreen') : t('assistant.fullscreen'))}"
                  aria-label="${escapeAttr(isFullscreen ? t('assistant.exitFullscreen') : t('assistant.fullscreen'))}">
            ${isFullscreen ? FULLSCREEN_EXIT_SVG : FULLSCREEN_ENTER_SVG}
            <span>${escapeHtml(isFullscreen ? t('assistant.exitShort') : t('assistant.fullscreenShort'))}</span>
          </button>
        </div>
      </div>
    </div>

    ${resumePickerHtml}
  `;
}

export function renderAssistantMobileKeybarHtml({
  modifiers = { ctrl: false, alt: false, shift: false },
  selectMode = false,
  moreKeysOpen = false,
  uploadingImage = false,
  hasDraft = false,
} = {}) {
  const anyModArmed = hasActiveModifiers(modifiers);
  const armedLabel = anyModArmed ? formatActiveModifiersLabel(modifiers) : '';
  const trayOpen = moreKeysOpen || anyModArmed;

  return `
    <div class="term-mobile-keybar" data-mobile-keybar="true" role="toolbar" aria-label="${escapeAttr(t('keybar.toolbarAria'))}">
      <!-- Expandable Extra Keys Tray (opens cleanly ABOVE Row 1 when ⌨ is tapped) -->
      <div class="term-keybar-tray ${trayOpen ? 'is-open' : ''}" data-keybar-tray="true" ${trayOpen ? '' : 'hidden'}>
        <div class="term-keybar-tray-row">
          <button type="button" tabindex="-1" class="term-keycap term-keycap-flex ${modifiers.ctrl ? 'is-mod-active' : ''}" data-keybar-mod="ctrl" aria-pressed="${modifiers.ctrl ? 'true' : 'false'}" aria-label="${escapeAttr(modifiers.ctrl ? t('keybar.disableMod', { mod: t('keybar.modCtrl') }) : t('keybar.enableMod', { mod: t('keybar.modCtrl') }))}">
            <span>Ctrl</span>
            <span class="term-keycap-dot" aria-hidden="true" ${modifiers.ctrl ? '' : 'hidden'}></span>
          </button>
          <button type="button" tabindex="-1" class="term-keycap term-keycap-flex ${modifiers.alt ? 'is-mod-active' : ''}" data-keybar-mod="alt" aria-pressed="${modifiers.alt ? 'true' : 'false'}" aria-label="${escapeAttr(modifiers.alt ? t('keybar.disableMod', { mod: t('keybar.modAlt') }) : t('keybar.enableMod', { mod: t('keybar.modAlt') }))}">
            <span>Alt</span>
            <span class="term-keycap-dot" aria-hidden="true" ${modifiers.alt ? '' : 'hidden'}></span>
          </button>
          <button type="button" tabindex="-1" class="term-keycap term-keycap-flex ${modifiers.shift ? 'is-mod-active' : ''}" data-keybar-mod="shift" aria-pressed="${modifiers.shift ? 'true' : 'false'}" aria-label="${escapeAttr(modifiers.shift ? t('keybar.disableMod', { mod: t('keybar.modShift') }) : t('keybar.enableMod', { mod: t('keybar.modShift') }))}">
            <span>Shift</span>
            <span class="term-keycap-dot" aria-hidden="true" ${modifiers.shift ? '' : 'hidden'}></span>
          </button>
          <button type="button" tabindex="-1" class="term-keycap term-keycap-flex-lg is-altm" data-keybar-key="alt_m" aria-label="${escapeAttr(t('keybar.sendAltM'))}">Alt+M</button>
          <button type="button" tabindex="-1" class="term-keycap term-keycap-arrow" data-keybar-arrow="left" aria-label="${escapeAttr(t('keybar.arrowLeft'))}">${ARROW_LEFT_SVG}</button>
          <button type="button" tabindex="-1" class="term-keycap term-keycap-arrow" data-keybar-arrow="right" aria-label="${escapeAttr(t('keybar.arrowRight'))}">${ARROW_RIGHT_SVG}</button>
          <button type="button" tabindex="-1" class="term-keycap term-keycap-insert" data-keybar-insert-only="true" ${hasDraft ? '' : 'disabled'} title="${escapeAttr(t('keybar.composerInsertOnlyTitle'))}">${escapeHtml(t('keybar.composerInsertOnly'))}</button>
        </div>
        <div class="term-keybar-armed-row" data-keybar-armed-row="true" ${anyModArmed ? '' : 'hidden'}>
          <button type="button" tabindex="-1" class="term-keybar-armed-badge" data-keybar-clear-mods="true" title="${escapeAttr(t('keybar.clearModTitle'))}" aria-label="${escapeAttr(t('keybar.clearModAria', { label: armedLabel }))}">
            <span class="term-keybar-armed-dot" aria-hidden="true"></span>
            <span class="term-keybar-armed-text mono" data-keybar-armed-text="true">${escapeHtml(armedLabel)}+... <span class="term-keybar-armed-wait">${escapeHtml(t('keybar.waitingInput'))}</span></span>
            ${CLOSE_SVG}
          </button>
        </div>
      </div>

      <!-- Row 1: Quick Keys (Esc | Ctrl+C | Tab | Select | Up | Down | More) -->
      <div class="term-keybar-quick">
        <button type="button" tabindex="-1" class="term-keycap term-keycap-flex" data-keybar-key="esc" aria-label="${escapeAttr(t('keybar.sendEsc'))}">Esc</button>
        <button type="button" tabindex="-1" class="term-keycap term-keycap-flex-lg is-danger" data-keybar-key="ctrl_c" aria-label="${escapeAttr(t('keybar.sendCtrlC'))}">Ctrl+C</button>
        <button type="button" tabindex="-1" class="term-keycap term-keycap-flex-sm" data-keybar-key="tab" aria-label="${escapeAttr(t('keybar.sendTab'))}">Tab</button>
        <button type="button" tabindex="-1" class="term-keycap term-keycap-select ${selectMode ? 'is-select-active' : ''}" data-keybar-select="true" aria-pressed="${selectMode ? 'true' : 'false'}" aria-label="${escapeAttr(selectMode ? t('keybar.exitSelect') : t('keybar.enterSelect'))}">
          ${TEXT_SELECT_SVG}
          <span data-keybar-select-label="true">${escapeHtml(t('keybar.select'))}</span>
        </button>
        <button type="button" tabindex="-1" class="term-keycap term-keycap-arrow" data-keybar-arrow="up" aria-label="${escapeAttr(t('keybar.arrowUp'))}">${ARROW_UP_SVG}</button>
        <button type="button" tabindex="-1" class="term-keycap term-keycap-arrow" data-keybar-arrow="down" aria-label="${escapeAttr(t('keybar.arrowDown'))}">${ARROW_DOWN_SVG}</button>
        <button type="button" tabindex="-1" class="term-keycap term-keycap-more ${trayOpen ? 'is-mod-active' : ''}" data-keybar-more="true" aria-expanded="${trayOpen ? 'true' : 'false'}" title="${escapeAttr(moreKeysOpen ? t('keybar.hideMoreKeys') : t('keybar.moreKeys'))}" aria-label="${escapeAttr(moreKeysOpen ? t('keybar.hideMoreKeys') : t('keybar.moreKeys'))}">
          ${KEYBOARD_SVG}
          <span class="term-keycap-dot" data-keybar-more-dot="true" aria-hidden="true" ${anyModArmed && !moreKeysOpen ? '' : 'hidden'}></span>
        </button>
      </div>

      <!-- Row 2: WeChat-Style Bottom Composer (Image | Message Input | Send/Enter) -->
      <div class="term-wechat-composer" data-mobile-wechat-composer="true">
        <input type="file" accept="image/*" multiple tabindex="-1" aria-hidden="true" id="site-term-image-input" class="sr-only">
        <button type="button"
                tabindex="-1"
                class="term-composer-img-btn ${uploadingImage ? 'is-uploading' : ''}"
                data-keybar-upload-image="true"
                ${uploadingImage ? 'disabled' : ''}
                title="${escapeAttr(t('keybar.uploadImageTitle'))}"
                aria-label="${escapeAttr(uploadingImage ? t('keybar.uploadingImageAria') : t('keybar.uploadImageAria'))}">
          <span class="term-composer-img-icon" data-upload-icon="true" ${uploadingImage ? 'hidden' : ''}>${IMAGE_PLUS_SVG}</span>
          <span class="term-composer-img-spinner" data-upload-spinner="true" ${uploadingImage ? '' : 'hidden'} aria-hidden="true"></span>
        </button>

        <div class="term-composer-box" data-composer-box="true">
          <textarea id="site-term-composer-input"
                    class="term-composer-textarea"
                    rows="1"
                    enterkeyhint="enter"
                    autocorrect="off"
                    autocapitalize="none"
                    spellcheck="false"
                    data-mobile-composer-input="true"
                    placeholder="${escapeAttr(anyModArmed ? t('keybar.composerArmedPlaceholder', { label: armedLabel }) : t('keybar.composerPlaceholder'))}"></textarea>

          <button type="button"
                  tabindex="-1"
                  class="term-composer-send-btn ${hasDraft ? 'has-draft' : ''}"
                  data-keybar-composer-send="true"
                  title="${escapeAttr(hasDraft ? t('keybar.composerSendAria') : t('keybar.composerEnterAria'))}"
                  aria-label="${escapeAttr(hasDraft ? t('keybar.composerSendAria') : t('keybar.composerEnterAria'))}">
            <span class="term-send-arrow" data-send-arrow="true" ${hasDraft ? '' : 'hidden'}>${ARROW_UP_SVG}</span>
            <span class="term-send-enter" data-send-enter="true" ${hasDraft ? 'hidden' : ''}>${RETURN_KEY_SVG}</span>
          </button>
        </div>
      </div>
    </div>
  `;
}

export function renderAssistantSelectionHudHtml() {
  return `
    <div id="site-terminal-select-hud" class="term-select-hud" hidden>
      <div class="term-select-pill" data-terminal-select-bar="true">
        <span class="term-select-pill-status">
          <span class="term-select-pill-dot" aria-hidden="true"></span>
          <span data-select-count-label="true">${escapeHtml(t('selectHud.dragToSelect'))}</span>
        </span>
        <button type="button"
                class="term-select-pill-btn is-primary"
                data-action="assistant-select-copy"
                disabled>
          ${COPY_BTN_SVG}
          <span data-select-copy-label="true">${escapeHtml(t('selectHud.copy'))}</span>
        </button>
        <button type="button"
                class="term-select-pill-btn"
                data-action="assistant-select-line"
                data-select-line-label="true">${escapeHtml(t('selectHud.selectLine'))}</button>
        <button type="button"
                class="term-select-pill-close"
                data-action="assistant-select-close"
                title="${escapeAttr(t('selectHud.exit'))}"
                aria-label="${escapeAttr(t('selectHud.exit'))}">${CLOSE_SVG}</button>
      </div>
      <div class="term-select-handle term-select-handle-start" data-select-handle="start" hidden>
        <span class="term-select-handle-drop"></span>
      </div>
      <div class="term-select-handle term-select-handle-end" data-select-handle="end" hidden>
        <span class="term-select-handle-drop"></span>
      </div>
    </div>
  `;
}

export function renderAssistantTerminalOverlay({ wsStatus = 'idle', wsDetail = '', busyAction = '' } = {}) {
  if (busyAction) {
    return `
      <span class="spinner"></span>
      <span>${escapeHtml(busyAction)}</span>
    `;
  }
  if (wsStatus === 'connecting') {
    return `
      <span class="spinner"></span>
      <span>${escapeHtml(t('assistant.connectingBanner'))}</span>
    `;
  }
  if (wsStatus === 'disconnected') {
    return `
      <span class="status-dot dot-danger"></span>
      <span>${escapeHtml(t('assistant.disconnectedBanner', { detail: wsDetail ? ` (${wsDetail})` : '' }))}</span>
      <button type="button" class="btn btn-secondary btn-sm" data-action="assistant-term-reconnect">${escapeHtml(t('assistant.reconnectNow'))}</button>
    `;
  }
  return '';
}

export function renderAssistantTerminalShell(opts = {}, nowMs = Date.now()) {
  const cols = Number(opts?.dims?.cols) || 100;
  const rows = Number(opts?.dims?.rows) || 36;
  return `
    <div class="win-resize-w" data-resize-dir="w" role="separator" aria-orientation="vertical" aria-label="${escapeAttr(t('assistant.resizeW'))}" title="${escapeAttr(t('assistant.resizeW'))}"></div>
    <div class="win-resize-n" data-resize-dir="n" role="separator" aria-orientation="horizontal" aria-label="${escapeAttr(t('assistant.resizeN'))}" title="${escapeAttr(t('assistant.resizeN'))}">
      <span class="win-resize-n-pill" aria-hidden="true"></span>
    </div>
    <div class="win-resize-nw" data-resize-dir="nw" role="separator" aria-label="${escapeAttr(t('assistant.resizeNW'))}" title="${escapeAttr(t('assistant.resizeNW'))}">
      <span class="win-resize-nw-grip" aria-hidden="true"></span>
    </div>
    <div class="assistant-header" id="assistant-header-slot">
      ${renderAssistantTerminalHeader(opts, nowMs)}
    </div>
    <div class="assistant-terminal-body">
      <div id="site-terminal-mount" class="site-terminal-mount" aria-label="${escapeAttr(t('assistant.mountAria'))}"></div>
      ${renderAssistantSelectionHudHtml()}
      <button type="button"
              id="site-terminal-scroll-bottom"
              class="term-scroll-bottom-btn"
              data-action="assistant-scroll-bottom"
              title="${escapeAttr(t('assistant.scrollBottom'))}"
              aria-label="${escapeAttr(t('assistant.scrollBottom'))}"
              hidden>
        ${SCROLL_BOTTOM_SVG}
        <span class="term-scroll-bottom-dot" id="site-terminal-scroll-dot" aria-hidden="true" hidden></span>
      </button>
      <div id="site-terminal-overlay" class="terminal-overlay-banner" hidden></div>
    </div>
    <div id="site-terminal-keybar-slot" class="assistant-keybar-slot">
      ${renderAssistantMobileKeybarHtml(opts)}
    </div>
    <div class="assistant-terminal-footer">
      <span class="term-hint-text truncate">${escapeHtml(t('assistant.footerHint'))}</span>
      <span class="term-dims-badge mono tabular-nums" id="site-terminal-dims" data-term-dims="true">${escapeHtml(`${cols}×${rows}`)}</span>
    </div>
  `;
}

// ============================================================================
// Section 3: Per-Server Real-Time GPU & Training Task Cards
// ============================================================================

function formatTraceDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function normalizeAnalysisLabel(text) {
  if (!text) return '';
  const raw = String(text);
  if (getLang() === 'en') {
    return localizeBackendMessage(raw);
  }
  return raw
    .replace(/\u5f71\u5b50\s*Fork/gi, t('common.bgAnalysis'))
    .replace(/\u0053hadow\s+Fork/gi, t('common.bgAnalysis'))
    .replace(/\u5f71\u5b50/g, '\u540e\u53f0');
}

function renderTraceTimeline(trace, fallbackStep = '') {
  const steps = Array.isArray(trace) ? trace : [];
  if (steps.length === 0) {
    if (!fallbackStep) return '';
    return `
      <div class="trace-panel">
        <div class="trace-timeline">
          <div class="trace-step is-running">
            <span class="trace-node"></span>
            <div class="trace-step-body">
              <div class="trace-step-head">
                <span class="trace-step-title">${escapeHtml(normalizeAnalysisLabel(fallbackStep))}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="trace-panel">
      <div class="trace-timeline">
        ${steps
          .map((st) => {
            const status = st?.status || 'done';
            const durText = formatTraceDuration(st?.durationMs);
            const items = Array.isArray(st?.items) ? st.items.filter(Boolean) : [];
            const itemsHtml =
              items.length > 0
                ? `<ul class="trace-items">${items
                    .map((line) => `<li class="mono">${escapeHtml(normalizeAnalysisLabel(line))}</li>`)
                    .join('')}</ul>`
                : '';
            return `
              <div class="trace-step is-${escapeAttr(status)}">
                <span class="trace-node" aria-hidden="true">${status === 'done' ? '✓' : ''}</span>
                <div class="trace-step-body">
                  <div class="trace-step-head">
                    <span class="trace-step-title">${escapeHtml(normalizeAnalysisLabel(st?.title || st?.id || t('common.step')))}</span>
                    ${durText ? `<span class="trace-step-dur mono tabular-nums">${escapeHtml(durText)}</span>` : ''}
                  </div>
                  ${st?.detail ? `<div class="trace-step-detail">${escapeHtml(normalizeAnalysisLabel(st.detail))}</div>` : ''}
                  ${itemsHtml}
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    </div>
  `;
}

export function renderServersSection(
  state,
  nowMs = Date.now(),
  { freshPaneKeys = null, queryMode = 'readonly', expandedTraceKeys = null, activeHostBatches = null } = {}
) {
  const servers = (state?.config?.servers || []).filter((s) => s.enabled !== false);
  if (servers.length === 0) {
    return `
      <div class="band">
        <div class="tasks-empty">
          <span>${escapeHtml(t('servers.empty'))}</span>
          <button type="button" class="btn btn-primary btn-sm" data-action="open-servers-modal">${escapeHtml(t('servers.addSshServer'))}</button>
        </div>
      </div>
    `;
  }

  const pinnedAll = state?.config?.pinnedPanes || [];
  const fallbackIndexMap = new Map(pinnedAll.map((p, idx) => [p.paneKey, idx]));
  const telemetry = state?.telemetry || {};
  const reports = state?.reports || {};
  const queryStatus = state?.queryStatus || {};
  const iStates = state?.interventionStates || {};
  const alerts = Array.isArray(state?.alerts) ? state.alerts : [];
  const taskFailedPaneKeys = new Set(
    alerts.filter((a) => a.type === 'task_failed').map((a) => a.paneKey)
  );

  return servers
    .map((srv) => {
      const host = srv.host;
      const hostTel = telemetry[host];
      const hostPinned = pinnedAll
        .filter((p) => p.host === host)
        .sort((a, b) => comparePanesByCudaAsc(a, b, reports, fallbackIndexMap));
      const gpus = Array.isArray(hostTel?.gpus) ? hostTel.gpus : [];

      // Map GPU index -> bound tasks & confirmed failure flags
      const gpuBoundMap = new Map();
      const gpuFailedIdxSet = new Set();
      for (const pin of hostPinned) {
        const parsed = getReportParsed(reports[pin.paneKey]);
        const indices = Array.isArray(parsed?.gpu_indices) ? parsed.gpu_indices : [];
        const isFailed = taskFailedPaneKeys.has(pin.paneKey) || parsed?.status === 'failed';
        for (const idx of indices) {
          if (!gpuBoundMap.has(idx)) gpuBoundMap.set(idx, []);
          gpuBoundMap.get(idx).push({
            paneKey: pin.paneKey,
            taskName: parsed?.task_name || pin.label || pin.target,
            status: parsed?.status || 'idle',
          });
          if (isFailed) gpuFailedIdxSet.add(idx);
        }
      }

      const reachable = hostTel ? Boolean(hostTel.reachable) : null;
      const statusDot =
        reachable === true ? 'dot-ok' : reachable === false ? 'dot-danger' : 'dot-muted';
      const statusText =
        reachable === true ? t('common.online') : reachable === false ? t('common.offline') : t('common.waitingPoll');

      const activeGpuCount = gpus.filter(
        (g) => (g.utilPct || 0) >= 10 || (g.memUsedMiB || 0) >= 2000
      ).length;
      const totalMemUsed = gpus.reduce((s, g) => s + (g.memUsedMiB || 0), 0);
      const totalMemCap = gpus.reduce((s, g) => s + (g.memTotalMiB || 0), 0);
      const modelName = gpus[0]?.name ? gpus[0].name.replace(/^NVIDIA GeForce\s+/i, '') : '';

      const gpuSummaryParts = [];
      if (gpus.length > 0) {
        gpuSummaryParts.push(`${gpus.length}× ${modelName || 'GPU'}`);
        gpuSummaryParts.push(t('servers.summaryActive', { active: activeGpuCount, total: gpus.length }));
        gpuSummaryParts.push(t('servers.summaryVram', { used: formatGiB(totalMemUsed), cap: formatGiB(totalMemCap) }));
      }
      gpuSummaryParts.push(t('servers.summaryPanes', { n: hostPinned.length }));

      const disks = Array.isArray(hostTel?.disks) ? hostTel.disks : [];
      const disksHtml =
        disks.length > 0
          ? `<div class="disk-badges" aria-label="${escapeAttr(t('servers.diskAria'))}">
              ${disks
                .map((d) => {
                  const mount = d?.mount || '/';
                  const avail = Number(d?.availGiB);
                  const total = Number(d?.totalGiB);
                  const pct = Number(d?.usedPct);
                  const availText = Number.isFinite(avail)
                    ? `${avail < 10 ? avail.toFixed(1) : Math.round(avail)}G`
                    : '--';
                  const pctNum = Number.isFinite(pct) ? Math.round(pct) : null;
                  const isDanger = (pctNum !== null && pctNum >= 98) || (Number.isFinite(avail) && avail < 5);
                  const isWarn = !isDanger && pctNum !== null && pctNum >= 92;
                  const cls = isDanger ? 'is-danger' : isWarn ? 'is-warn' : '';
                  const dotHtml = isDanger
                    ? '<span class="status-dot dot-danger"></span>'
                    : isWarn
                      ? '<span class="status-dot dot-warn"></span>'
                      : '';
                  const totalText = Number.isFinite(total) ? `${Math.round(total)}G` : '--';
                  const tip = t('servers.diskTip', {
                    mount,
                    avail: availText,
                    total: totalText,
                    pctPart: pctNum !== null ? t('servers.diskUsedPart', { pct: pctNum }) : '',
                    warnPart: isDanger ? t('servers.diskDangerPart') : isWarn ? t('servers.diskWarnPart') : '',
                  });
                  return `<span class="disk-chip ${cls}" title="${escapeAttr(tip)}">${dotHtml}<span class="disk-chip-mount">${escapeHtml(mount)}</span><span>${escapeHtml(availText)} free${pctNum !== null ? ` (${pctNum}%)` : ''}</span></span>`;
                })
                .join('')}
            </div>`
          : '';

      const gpuStripHtml =
        gpus.length === 0
          ? `<div class="gpu-empty-strip">${escapeHtml(reachable === false ? t('servers.gpuEmptyOffline') : t('servers.gpuEmptyPending'))}</div>`
          : `<div class="gpu-strip" data-gpu-count="${gpus.length}">
              ${gpus
                .map((g) => {
                  const boundTasks = gpuBoundMap.get(g.index) || [];
                  const isBound = boundTasks.length > 0;
                  const isFailed = gpuFailedIdxSet.has(g.index);
                  const util = Number.isFinite(g.utilPct) ? Math.round(g.utilPct) : 0;
                  const memPct =
                    g.memTotalMiB > 0 ? Math.min(100, Math.round((g.memUsedMiB / g.memTotalMiB) * 100)) : 0;
                  const procs = Array.isArray(g.processes) ? g.processes : [];
                  const procPreview =
                    procs.length === 0
                      ? t('common.idle')
                      : procs.length === 1
                        ? `${procs[0].user || ''} · ${shortCmd(procs[0].cmd)}`
                        : `${procs[0].user || ''} · ${shortCmd(procs[0].cmd)} (+${procs.length - 1})`;

                  const utilFillCls = isFailed
                    ? 'fill-danger'
                    : util >= 60
                      ? 'fill-util-active'
                      : util >= 15
                        ? 'fill-util-mid'
                        : 'fill-util-idle';
                  const vramFillCls = memPct >= 90 ? 'fill-vram-high' : 'fill-vram';
                  const isGpuQuiet = util < 5 && (g.memUsedMiB || 0) < 1500;
                  const isBoundIdle = isBound && !isFailed && isGpuQuiet;
                  const isIdleCell = !isBound && !isFailed && isGpuQuiet;
                  const cellCls = [
                    'gpu-cell',
                    isFailed ? 'is-drop-alert' : isBoundIdle ? 'is-bound-idle' : isBound ? 'is-bound' : '',
                    isIdleCell ? 'is-idle-cell' : !isBound && !isFailed ? 'is-busy-other' : '',
                  ]
                    .filter(Boolean)
                    .join(' ');
                  const cellTitle = isBoundIdle
                    ? t('servers.gpuIdleDoneTip', { idx: g.index })
                    : '';

                  if (gpus.length === 1) {
                    return `
                      <button type="button" class="${cellCls}" data-action="gpu-popover" data-host="${escapeAttr(host)}" data-gpu-idx="${g.index}" ${cellTitle ? `title="${escapeAttr(cellTitle)}"` : ''}>
                        <div class="gpu-wide-left">
                          <span class="gpu-idx">GPU ${g.index}${isFailed ? ' <span class="status-dot dot-danger"></span>' : isBound ? ' <span class="status-dot dot-info"></span>' : ''}</span>
                          <span class="gpu-util ${util < 5 ? 'is-idle' : ''}">${util}%</span>
                          <span class="gpu-vram">${formatGiB(g.memUsedMiB)}/${formatGiB(g.memTotalMiB)} GiB</span>
                          <span class="gpu-temp ${(g.tempC || 0) >= 80 ? 'is-hot' : ''}">${g.tempC ?? '--'}°C · ${Math.round(g.powerW || 0)}W</span>
                          ${isFailed ? `<span class="pill pill-danger">${escapeHtml(t('queue.badgeFailed'))}</span>` : isBoundIdle ? `<span class="pill pill-shadow">${escapeHtml(t('servers.gpuIdleBadge'))}</span>` : ''}
                        </div>
                        <div class="gpu-wide-bars">
                          <div class="mini-bar-track"><div class="mini-bar-fill ${utilFillCls}" data-bar="util" style="width:${util}%"></div></div>
                          <div class="mini-bar-track"><div class="mini-bar-fill ${vramFillCls}" data-bar="vram" style="width:${memPct}%"></div></div>
                        </div>
                        <div class="gpu-wide-procs mono" title="${escapeAttr(procPreview)}">${escapeHtml(procPreview)}</div>
                      </button>
                    `;
                  }

                  return `
                    <button type="button" class="${cellCls}" data-action="gpu-popover" data-host="${escapeAttr(host)}" data-gpu-idx="${g.index}" ${cellTitle ? `title="${escapeAttr(cellTitle)}"` : ''}>
                      <div class="gpu-cell-top">
                        <span class="gpu-idx">
                          GPU ${g.index}
                          ${isFailed ? `<span class="status-dot dot-danger" title="${escapeAttr(t('servers.gpuFailedDotTitle'))}"></span>` : isBoundIdle ? `<span class="status-dot dot-muted" title="${escapeAttr(t('servers.gpuIdleDotTitle'))}"></span>` : isBound ? `<span class="status-dot dot-info" title="${escapeAttr(t('servers.gpuBoundDotTitle'))}"></span>` : ''}
                        </span>
                        <span class="gpu-temp ${(g.tempC || 0) >= 80 ? 'is-hot' : ''}">${g.tempC ?? '--'}°C</span>
                      </div>
                      <div class="gpu-metrics-row">
                        <span class="gpu-util ${util < 5 ? 'is-idle' : ''}">${util}%</span>
                        <span class="gpu-vram">${formatGiB(g.memUsedMiB)}/${formatGiB(g.memTotalMiB)}G</span>
                      </div>
                      <div class="gpu-bars">
                        <div class="mini-bar-track"><div class="mini-bar-fill ${utilFillCls}" data-bar="util" style="width:${util}%"></div></div>
                        <div class="mini-bar-track"><div class="mini-bar-fill ${vramFillCls}" data-bar="vram" style="width:${memPct}%"></div></div>
                      </div>
                      <div class="gpu-proc-line mono" title="${escapeAttr(procPreview)}">${escapeHtml(procPreview)}</div>
                    </button>
                  `;
                })
                .join('')}
            </div>`;

      const tasksHtml =
        hostPinned.length === 0
          ? `<div class="tasks-empty">
              <span>${escapeHtml(t('servers.hostNoPanes'))}</span>
              <button type="button" class="btn btn-secondary btn-sm" data-action="open-servers-modal" data-host="${escapeAttr(host)}">${escapeHtml(t('servers.discoverPanes'))}</button>
            </div>`
          : `<div class="tasks-grid ${hostPinned.length === 1 ? 'is-single' : ''}">
              ${hostPinned
                .map((pin) =>
                  renderTaskCard({
                    pin,
                    hostTel,
                    paneTel: findPaneTelemetry(state, host, pin.target, pin.paneKey),
                    envelope: reports[pin.paneKey],
                    qState: queryStatus[pin.paneKey],
                    iState: iStates[pin.paneKey],
                    hasTaskFailed: taskFailedPaneKeys.has(pin.paneKey),
                    isFreshReport: Boolean(freshPaneKeys && freshPaneKeys.has(pin.paneKey)),
                    traceExpanded: Boolean(expandedTraceKeys && expandedTraceKeys.has(pin.paneKey)),
                    queryMode,
                    nowMs,
                  })
                )
                .join('')}
            </div>`;

      return `
        <article class="server-band" id="server-sec-${escapeAttr(host)}" data-server-host="${escapeAttr(host)}">
          <header class="server-header">
            <div class="server-header-left">
              <span class="status-dot ${statusDot}"></span>
              <span class="server-host-name">${escapeHtml(host)}</span>
              ${srv.label && srv.label !== host ? `<span class="server-label">${escapeHtml(srv.label)}</span>` : ''}
              <span class="pill ${reachable === true ? 'pill-ok' : reachable === false ? 'pill-danger' : 'pill-neutral'}">${escapeHtml(statusText)}</span>
              <div class="server-meta-row tabular-nums">
                ${Number.isFinite(hostTel?.latencyMs) ? `<span class="mono">${Math.round(hostTel.latencyMs)} ms</span>` : ''}
                ${hostTel?.collectedAt ? `<span>${escapeHtml(t('servers.updatedAt', { age: formatRelativeAge(hostTel.collectedAt, nowMs) }))}</span>` : ''}
                <span>${escapeHtml(gpuSummaryParts.join(' · '))}</span>
              </div>
              ${disksHtml}
            </div>
            <div class="server-header-right">
              <button type="button" class="btn btn-ghost btn-sm" data-action="refresh-host" data-host="${escapeAttr(host)}">${escapeHtml(t('common.refresh'))}</button>
              ${(() => {
                if (hostPinned.length === 0) return '';
                const hostRunningCount = hostPinned.filter(
                  (p) => queryStatus?.[p.paneKey]?.state === 'running'
                ).length;
                const hostBatch = activeHostBatches?.get?.(host) || null;
                let hostBusy = false;
                let hostRem = hostRunningCount;
                let hostTot = hostPinned.length;
                if (hostBatch) {
                  const batchRem = [...hostBatch.paneKeys].filter(
                    (k) => queryStatus?.[k]?.state === 'running'
                  ).length;
                  if (batchRem > 0) {
                    hostBusy = true;
                    hostRem = batchRem;
                    hostTot = hostBatch.total;
                  } else if (
                    !hostBatch.apiSettled ||
                    (!hostBatch.seenAnyRunning && nowMs - hostBatch.startedAtMs < 1500)
                  ) {
                    hostBusy = true;
                    hostRem = hostBatch.total;
                    hostTot = hostBatch.total;
                  }
                } else if (hostRunningCount > 0) {
                  hostBusy = true;
                  hostRem = hostRunningCount;
                  hostTot = hostPinned.length;
                }
                if (hostBusy) {
                  return `<button type="button" class="btn btn-sm btn-query-host is-busy-disabled" data-action="query-host" data-host="${escapeAttr(host)}" disabled aria-busy="true" title="${escapeAttr(t('servers.queryHostBusyTitle'))}"><span class="btn-busy-spinner" aria-hidden="true"></span><span class="tabular-nums">${escapeHtml(t('servers.queryHostBusy', { remaining: hostRem, total: hostTot }))}</span></button>`;
                }
                return `<button type="button" class="btn btn-ghost btn-sm btn-query-host" data-action="query-host" data-host="${escapeAttr(host)}" title="${escapeAttr(t('servers.queryHostTitle'))}">${escapeHtml(t('servers.queryHost'))}</button>`;
              })()}
              <button type="button" class="btn btn-secondary btn-sm" data-action="open-servers-modal" data-host="${escapeAttr(host)}">${escapeHtml(t('servers.discoverPanes'))}</button>
            </div>
          </header>
          ${
            reachable === false
              ? `<div class="server-error-bar">
                  <span class="truncate">${escapeHtml(t('servers.sshError', { error: localizeBackendMessage(hostTel?.error, 'common.unknownError') }))}</span>
                  <button type="button" class="btn btn-danger-tint btn-sm" data-action="refresh-host" data-host="${escapeAttr(host)}">${escapeHtml(t('common.retry'))}</button>
                </div>`
              : ''
          }
          ${gpuStripHtml}
          ${tasksHtml}
        </article>
      `;
    })
    .join('');
}

function isSameLocalDay(d1, d2) {
  return (
    d1.getFullYear() === d2.getFullYear() &&
    d1.getMonth() === d2.getMonth() &&
    d1.getDate() === d2.getDate()
  );
}

function formatCompactEtaRange(rangeStr, refIso = null, nowMs = Date.now()) {
  if (!rangeStr) return '';
  const raw = String(rangeStr).trim();
  if (!raw) return '';

  const isoRe = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g;
  if (!isoRe.test(raw)) return raw;
  isoRe.lastIndex = 0;

  const refMs = refIso ? parseIsoMs(refIso) : null;
  let anchorDate = refMs !== null ? new Date(refMs) : null;
  let replacedAny = false;
  const pad2 = (n) => String(n).padStart(2, '0');

  let out = raw.replace(isoRe, (token) => {
    const normalized = token.includes('T') ? token : token.replace(' ', 'T');
    const ms = parseIsoMs(normalized);
    if (ms === null) return token;
    replacedAny = true;
    const d = new Date(ms);
    const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    if (anchorDate && isSameLocalDay(d, anchorDate)) {
      return hm;
    }
    const hadRef = anchorDate !== null;
    anchorDate = d;
    if (!hadRef) {
      return formatExactClock(ms, nowMs);
    }
    return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${hm}`;
  });

  if (replacedAny) {
    out = out.replace(/\s*(?:[~–—]|至)\s*|\s+(?:-|to)\s+/gi, '~');
  }
  return out;
}

function shortCmd(cmd) {
  if (!cmd) return 'proc';
  const cleaned = String(cmd).trim();
  const parts = cleaned.split(/\s+/);
  // Find python script or last meaningful executable
  for (const p of parts) {
    if (p.endsWith('.py') || p.endsWith('.sh')) {
      return p.split('/').pop();
    }
  }
  return parts[0].split('/').pop() || cleaned.slice(0, 28);
}

function splitMetricSegments(raw) {
  const out = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '(' || ch === '（' || ch === '[') {
      depth++;
      cur += ch;
    } else if (ch === ')' || ch === '）' || ch === ']') {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (depth === 0 && (ch === ',' || ch === '，' || ch === '、' || ch === ';' || ch === '；')) {
      const t = cur.trim();
      if (t) out.push(t);
      cur = '';
    } else {
      cur += ch;
    }
  }
  const tail = cur.trim();
  if (tail) out.push(tail);
  return out;
}

function findTopLevelDelimiter(str, chars) {
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(' || ch === '（' || ch === '[') {
      depth++;
    } else if (ch === ')' || ch === '）' || ch === ']') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && chars.includes(ch)) {
      return i;
    }
  }
  return -1;
}

function parseMetricChips(rawKeyMetric, maxChips = 6) {
  if (!rawKeyMetric) return { chips: [], extraCount: 0 };
  const raw = String(rawKeyMetric).trim();
  if (!raw) return { chips: [], extraCount: 0 };

  const segments = splitMetricSegments(raw);
  const parsed = [];

  for (const seg of segments) {
    // Handle leading status prefix before a k=v pair, e.g. "Gate 2 PASS: F_air=0.12%"
    let work = seg;
    const colonIdx0 = findTopLevelDelimiter(work, ':：');
    if (colonIdx0 > 1 && colonIdx0 <= 26) {
      const before = work.slice(0, colonIdx0).trim();
      const after = work.slice(colonIdx0 + 1).trim();
      if (
        before.length >= 2 &&
        !before.includes('=') &&
        after &&
        findTopLevelDelimiter(after, '=') > 0
      ) {
        parsed.push({ kind: 'tag', text: before });
        work = after;
      }
    }

    const eqIdx = findTopLevelDelimiter(work, '=');
    if (eqIdx > 0) {
      const k = work.slice(0, eqIdx).trim();
      const v = work.slice(eqIdx + 1).trim();
      if (k && v && k.length <= 28 && v.length <= 28 && k.split(/\s+/).length <= 3) {
        parsed.push({ kind: 'kv', k, v });
        continue;
      }
    }

    const colonIdx = findTopLevelDelimiter(work, ':：');
    if (colonIdx > 0) {
      const k = work.slice(0, colonIdx).trim();
      const v = work.slice(colonIdx + 1).trim();
      if (k && v && k.length <= 24 && v.length <= 28 && k.split(/\s+/).length <= 3) {
        parsed.push({ kind: 'kv', k, v });
        continue;
      }
    }

    parsed.push({ kind: 'tag', text: work });
  }

  const chips = parsed.slice(0, maxChips);
  const extraCount = Math.max(0, parsed.length - chips.length);
  return { chips, extraCount };
}

function renderTaskCard({
  pin,
  hostTel,
  paneTel,
  envelope,
  qState,
  iState,
  hasTaskFailed = false,
  isFreshReport = false,
  traceExpanded = false,
  queryMode = 'readonly',
  nowMs,
}) {
  const parsed = getReportParsed(envelope);
  const isQuerying = qState?.state === 'running';
  const taskName = parsed?.task_name || pin.label || pin.target;
  const agentType = paneTel?.agentType || 'tmux';
  const gpus = Array.isArray(hostTel?.gpus) ? hostTel.gpus : [];
  const gpuByIdx = new Map(gpus.map((g) => [g.index, g]));
  const effectiveStatus = getEffectiveStatus(parsed);
  const isConfirmedFailed = hasTaskFailed || effectiveStatus === 'failed';
  const taskCompleted = isTaskCompleted(parsed);

  // Determine status pill
  let statusPill = { label: t('status.unanalyzed'), cls: 'pill-neutral' };
  const resolvedMeta = effectiveStatus ? getStatusMeta(effectiveStatus) : null;
  if (isQuerying) {
    statusPill = {
      label: t('status.analyzing'),
      cls: 'pill-info',
    };
  } else if (resolvedMeta) {
    statusPill = resolvedMeta;
  } else if (envelope && envelope.ok === false) {
    statusPill = { label: t('status.parseFailed'), cls: 'pill-danger' };
  }

  // Resolve shared Gantt stage timeline once so Band 1 ETA, Band 2 Stepper, and Band 3 KPI stay 100% locked (#205)
  const stages = Array.isArray(parsed?.stages) ? parsed.stages : [];
  const resolvedTimeline = parsed ? resolveStageTimeline(stages, parsed, nowMs) : [];
  const reportTs = envelope?.finishedAt || envelope?.updatedAt || parsed?.reported_at || null;
  const interventionReportTs = getReportTimestampIso(parsed, envelope);
  const reportTsMs = parseIsoMs(reportTs);
  const reportAgeMs = reportTsMs !== null ? Math.max(0, nowMs - reportTsMs) : 0;
  const reportAgeLabel = reportTs ? formatRelativeAge(reportTs, nowMs) : '';

  // Band 1 Row 1 Right: compact ETA or completion clock pill (ZERO redundant completed/stale past ETA!)
  const overallEtaIso = getSanitizedOverallEtaIso(parsed, parseIsoMs(interventionReportTs) ?? reportTsMs);
  const rawEtaRange = parsed?.overall_eta_range ? String(parsed.overall_eta_range).trim() : '';
  const compactEtaRange = rawEtaRange ? formatCompactEtaRange(rawEtaRange, overallEtaIso, nowMs) : '';
  const etaPrefix = t('task.etaPrefix');
  let etaPillHtml = '';
  if (taskCompleted) {
    const completedIso = getCompletedEtaIso(parsed, envelope);
    const completedMs = parseIsoMs(completedIso);
    if (completedMs !== null && completedMs <= nowMs + 10 * 60 * 1000) {
      const doneClock = formatExactClock(completedMs, nowMs);
      etaPillHtml = `<span class="task-eta-pill is-done mono tabular-nums" title="${escapeAttr(t('task.doneAtTitle', { time: doneClock }))}">${escapeHtml(t('task.doneAt', { time: doneClock }))}</span>`;
    }
  } else if (overallEtaIso) {
    const cd = formatCountdown(overallEtaIso, nowMs);
    const exactStr = formatExactClock(overallEtaIso, nowMs);
    const tipText =
      rawEtaRange && !/^(已完成|completed|done|已结束)$/i.test(rawEtaRange)
        ? t('task.etaRangeTip', { clock: exactStr, range: rawEtaRange })
        : t('task.etaExactTip', { clock: exactStr });
    const displayText = cd.isOverdue ? cd.text : `${etaPrefix}${cd.text}`;
    etaPillHtml = `<span class="task-eta-pill ${cd.isOverdue ? 'is-overdue' : ''} mono tabular-nums" data-countdown-iso="${escapeAttr(overallEtaIso)}" data-countdown-prefix="${escapeAttr(etaPrefix)}" title="${escapeAttr(tipText)}">${escapeHtml(displayText)}</span>`;
  } else if (effectiveStatus === 'running') {
    const estTip =
      rawEtaRange && !/^(已完成|completed|done|已结束)$/i.test(rawEtaRange)
        ? t('task.estimatingRangeTip', { range: rawEtaRange })
        : t('task.estimatingTip');
    etaPillHtml = `<span class="task-eta-pill is-estimating" title="${escapeAttr(estTip)}">${escapeHtml(t('task.estimating'))}</span>`;
  } else if (rawEtaRange && !/^(已完成|completed|done|已结束)$/i.test(rawEtaRange)) {
    etaPillHtml = `<span class="task-eta-pill is-muted truncate" title="${escapeAttr(t('task.etaMutedTip', { range: rawEtaRange }))}">${escapeHtml(compactEtaRange)}</span>`;
  }

  // Bound GPU chips with live real-time util% (sorted ascending, calm idle-done styling)
  const rawBoundIndices = Array.isArray(parsed?.gpu_indices) ? parsed.gpu_indices : [];
  const boundIndices = Array.from(
    new Set(
      rawBoundIndices
        .map((v) => Number(v))
        .filter((n) => Number.isFinite(n) && Number.isInteger(n) && n >= 0)
    )
  ).sort((a, b) => a - b);
  const gpuChipsHtml = boundIndices
    .map((idx) => {
      const g = gpuByIdx.get(idx);
      const isQuiet = g && (g.utilPct || 0) < 5 && (g.memUsedMiB || 0) < 1500;
      const isIdleWhileRunning = !isConfirmedFailed && effectiveStatus === 'running' && isQuiet;
      const utilStr = g && Number.isFinite(g.utilPct) ? ` · ${Math.round(g.utilPct)}%` : '';
      const active = g && ((g.utilPct || 0) >= 10 || (g.memUsedMiB || 0) >= 2000);
      const cls = isConfirmedFailed
        ? 'is-drop'
        : isIdleWhileRunning
          ? 'is-idle-done'
          : active
            ? 'is-active'
            : '';
      const tip = isIdleWhileRunning
        ? t('servers.gpuIdleDoneTip', { idx })
        : '';
      return `<span class="gpu-chip ${cls}" data-gpu-chip="${escapeAttr(`${pin.host}::${idx}`)}" ${tip ? `title="${escapeAttr(tip)}"` : ''}>GPU ${idx}${escapeHtml(utilStr)}</span>`;
    })
    .join('');

  // AT MOST ONE concise supervision chip (prefer compact tmux badge; fallback to auto_supervision description)
  let singleSupText = '';
  let singleSupTitle = '';
  const paneBadges = Array.isArray(paneTel?.badges) ? paneTel.badges.filter(Boolean) : [];
  const autoSupDesc =
    parsed?.auto_supervision?.has_timer_or_cron && parsed.auto_supervision.description
      ? String(parsed.auto_supervision.description).trim()
      : '';
  if (paneBadges.length > 0) {
    singleSupText = paneBadges[0];
    singleSupTitle = autoSupDesc ? `${paneBadges.join(' · ')}\n${autoSupDesc}` : paneBadges.join(' · ');
  } else if (autoSupDesc) {
    singleSupText = autoSupDesc;
    singleSupTitle = autoSupDesc;
  }
  const supHtml = singleSupText
    ? `<span class="sup-chip" title="${escapeAttr(singleSupTitle)}"><span class="sup-chip-text truncate">${escapeHtml(singleSupText)}</span></span>`
    : '';

  // Band 1 Row 2 Right: concise relative time + expandable trace toggle button
  const metaTip = formatMetaTooltip(envelope?.meta);
  const savedTrace = Array.isArray(envelope?.meta?.trace) ? envelope.meta.trace : [];
  const traceToggleChipHtml =
    !isQuerying && savedTrace.length > 0
      ? `<button type="button" class="trace-toggle-chip ${traceExpanded ? 'is-open' : ''}" data-action="toggle-trace" data-pane-key="${escapeAttr(pin.paneKey)}" aria-expanded="${traceExpanded ? 'true' : 'false'}" title="${escapeAttr(t('task.traceToggleTitle'))}"><span class="trace-toggle-label">${escapeHtml(traceExpanded ? t('task.traceCollapse') : t('task.traceShow'))}</span>${CHEVRON_DOWN_SVG}</button>`
      : '';
  const freshnessMetaHtml = reportTs
    ? `<span class="task-freshness-text tabular-nums" title="${escapeAttr(metaTip || t('task.freshnessTitle', { clock: formatExactClock(reportTs, nowMs) }))}">${escapeHtml(reportAgeLabel)}</span>`
    : `<span class="task-freshness-text">${escapeHtml(t('status.unanalyzed'))}</span>`;

  // Band 2: Multi-stage horizontal stepper (live-synced with Gantt NOW hairline, #205)
  const stepperHtml =
    stages.length > 0
      ? `<div class="stepper">
          ${stages
            .map((st, idx) => {
              const stStatus = st.status || 'pending';
              const win = resolvedTimeline[idx] || null;
              const hasLiveWindow =
                stStatus === 'running' &&
                win &&
                Number.isFinite(win.startMs) &&
                Number.isFinite(win.endMs) &&
                win.endMs > win.startMs;
              const livePctFloat = computeLiveStagePct(st, win, nowMs);
              const livePctInt = Math.round(livePctFloat);
              const startAttr = hasLiveWindow ? Math.round(win.startMs) : null;
              const endAttr = hasLiveWindow ? Math.round(win.endMs) : null;
              const pct = stStatus === 'done' ? 100 : hasLiveWindow ? livePctFloat : livePctInt;
              const pctHtml =
                stStatus === 'done'
                  ? `<span class="step-pct">${escapeHtml(t('stage.doneShort'))}</span>`
                  : stStatus === 'skipped'
                    ? `<span class="step-pct">${escapeHtml(t('stage.skippedShort'))}</span>`
                    : hasLiveWindow
                      ? `<span class="step-pct tabular-nums" data-live-stage-pct="1" data-start-ms="${startAttr}" data-end-ms="${endAttr}">${livePctInt}%</span>`
                      : Number.isFinite(st.progress_pct)
                        ? `<span class="step-pct tabular-nums">${Math.round(st.progress_pct)}%</span>`
                        : `<span class="step-pct">${escapeHtml(getStageLabel(stStatus))}</span>`;
              const fillHtml = hasLiveWindow
                ? `<div class="step-bar-fill" data-live-stage-fill="1" data-start-ms="${startAttr}" data-end-ms="${endAttr}" style="width:${livePctFloat.toFixed(2)}%"></div>`
                : `<div class="step-bar-fill" style="width:${pct}%"></div>`;
              const etaLabel = st.eta_iso
                ? formatExactClock(st.eta_iso, nowMs)
                : Number.isFinite(st.duration_hours)
                  ? `~${formatDurationShort(st.duration_hours)}`
                  : getStageLabel(stStatus);
              const humanTag = getStageHumanTagState(
                st,
                idx,
                stages,
                parsed,
                iState,
                interventionReportTs
              );
              const liveTitleExtra = hasLiveWindow
                ? t('task.liveStageTip', {
                    livePct: livePctInt,
                    measuredPart: Number.isFinite(st.progress_pct)
                      ? t('task.measuredPart', {
                          pct: Math.round(st.progress_pct),
                          agePart: reportAgeLabel ? ` (${reportAgeLabel})` : '',
                        })
                      : '',
                  })
                : '';
              const stepTitle = `${st.name || st.id} (${getStageLabel(stStatus)})${liveTitleExtra}${humanTag ? ` · ${humanTag.title}` : ''}${st.note ? ` · ${st.note}` : ''}`;
              return `
                <div class="step-node stage-item is-${escapeAttr(stStatus)}" title="${escapeAttr(stepTitle)}">
                  <div class="step-node-top">
                    <span class="step-name">${escapeHtml(st.name || st.id || 'Stage')}</span>
                    ${pctHtml}
                  </div>
                  <div class="step-bar">${fillHtml}</div>
                  <div class="step-meta">
                    <span class="step-eta truncate" title="${escapeAttr(etaLabel)}">${escapeHtml(etaLabel)}</span>
                    ${humanTag ? `<span class="step-human-tag is-${escapeAttr(humanTag.state)}" title="${escapeAttr(humanTag.title)}">${escapeHtml(humanTag.shortText)}</span>` : ''}
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>`
      : '';

  // Band 3: Structured Telemetry Block (2-Column KPI Grid live-synced with Gantt + Parsed Metric Chips)
  const m = parsed?.metrics || {};
  const activeRunningWin =
    effectiveStatus === 'running'
      ? resolvedTimeline.find(
          (w) =>
            w &&
            w.status === 'running' &&
            Number.isFinite(w.startMs) &&
            Number.isFinite(w.endMs) &&
            w.endMs > w.startMs
        ) || null
      : null;

  let progressValHtml = '';
  let progressPctHtml = '';
  let progressCellTitle = '';
  const hasCurrentStep = m.current_step !== null && m.current_step !== undefined;
  const totalStepsNum =
    m.total_steps !== null && m.total_steps !== undefined && Number(m.total_steps) > 0
      ? Number(m.total_steps)
      : null;
  const unitStr = m.unit ? String(m.unit).trim() : '';
  const unitSuffix = unitStr ? ` ${unitStr}` : '';

  if (activeRunningWin) {
    const kpiStartMs = Math.round(activeRunningWin.startMs);
    const kpiEndMs = Math.round(activeRunningWin.endMs);
    const kpiLivePctFloat = computeLiveStagePct(activeRunningWin.stage, activeRunningWin, nowMs);
    const kpiLivePctInt = Math.round(kpiLivePctFloat);
    progressPctHtml = `<span class="task-kpi-pct" data-live-kpi-pct="1" data-start-ms="${kpiStartMs}" data-end-ms="${kpiEndMs}">${kpiLivePctInt}%</span>`;

    if (totalStepsNum !== null) {
      const baseStepNum =
        hasCurrentStep && Number.isFinite(Number(m.current_step)) ? Number(m.current_step) : 0;
      const snapPct = (baseStepNum / totalStepsNum) * 100;
      const isStale = reportAgeMs > 2 * 60 * 1000;
      const shouldProject = isStale && kpiLivePctFloat > snapPct + 1;
      const displayStepText = shouldProject
        ? `~${Math.max(baseStepNum, Math.min(totalStepsNum, Math.round((kpiLivePctFloat / 100) * totalStepsNum)))} / ${totalStepsNum}${unitSuffix}`
        : `${baseStepNum} / ${totalStepsNum}${unitSuffix}`;
      progressCellTitle = t('task.kpiProjectedTip', {
        base: baseStepNum,
        total: totalStepsNum,
        unit: unitSuffix,
        agePart: reportAgeLabel ? ` (${reportAgeLabel})` : '',
      });
      progressValHtml = `<span class="truncate" data-live-kpi-step="1" data-total-steps="${totalStepsNum}" data-base-step="${baseStepNum}" data-unit="${escapeAttr(unitStr)}" data-report-ts-ms="${reportTsMs ?? ''}" data-start-ms="${kpiStartMs}" data-end-ms="${kpiEndMs}">${escapeHtml(displayStepText)}</span>`;
    } else if (hasCurrentStep) {
      progressCellTitle = t('task.kpiStepTip', {
        livePct: kpiLivePctInt,
        step: m.current_step,
        unit: unitSuffix,
        agePart: reportAgeLabel ? ` (${reportAgeLabel})` : '',
      });
      progressValHtml = `<span class="truncate">${escapeHtml(m.current_step)}${escapeHtml(unitSuffix)}</span>`;
    } else {
      progressCellTitle = t('task.kpiStageTip', { livePct: kpiLivePctInt });
      progressValHtml = `<span class="truncate">${escapeHtml(activeRunningWin.stage?.name || t('stage.running'))}</span>`;
    }
  } else if (hasCurrentStep) {
    if (totalStepsNum !== null) {
      progressValHtml = `<span class="truncate">${escapeHtml(m.current_step)} / ${escapeHtml(m.total_steps)}${escapeHtml(unitSuffix)}</span>`;
      const calcPct = Math.max(
        0,
        Math.min(100, Math.round((Number(m.current_step) / totalStepsNum) * 100))
      );
      if (Number.isFinite(calcPct)) {
        progressPctHtml = `<span class="task-kpi-pct">${calcPct}%</span>`;
      }
    } else {
      progressValHtml = `<span class="truncate">${escapeHtml(m.current_step)}${escapeHtml(unitSuffix)}</span>`;
    }
  } else if (getEffectiveOverallPct(parsed) !== null) {
    progressValHtml = `<span class="truncate">${getEffectiveOverallPct(parsed)}%</span>`;
  } else if (m.total_steps !== null && m.total_steps !== undefined) {
    progressValHtml = `<span class="truncate">${escapeHtml(t('task.kpiTarget', { total: m.total_steps, unit: unitSuffix }))}</span>`;
  }

  const speedValStr = m.speed ? String(m.speed).trim() : '';
  const hasKpiStrip = Boolean(progressValHtml || progressPctHtml || speedValStr);
  const kpiGridHtml = hasKpiStrip
    ? `<div class="task-kpi-grid">
        <div class="task-kpi-cell" ${progressCellTitle ? `title="${escapeAttr(progressCellTitle)}"` : ''}>
          <span class="task-kpi-label">${escapeHtml(t('task.kpiProgress'))}</span>
          <span class="task-kpi-val mono tabular-nums">
            ${progressValHtml || '<span class="truncate">—</span>'}
            ${progressPctHtml}
          </span>
        </div>
        <div class="task-kpi-cell">
          <span class="task-kpi-label">${escapeHtml(t('task.kpiSpeed'))}</span>
          <span class="task-kpi-val mono tabular-nums truncate" title="${escapeAttr(speedValStr || t('task.kpiNoSpeed'))}">${escapeHtml(speedValStr || '—')}</span>
        </div>
      </div>`
    : '';

  const { chips: metricChips, extraCount: extraMetricCount } = parseMetricChips(m.key_metric, 6);
  const metricChipsHtml =
    metricChips.length > 0
      ? `<div class="task-metric-chips" title="${escapeAttr(m.key_metric)}">
          ${metricChips
            .map((c) =>
              c.kind === 'kv'
                ? `<span class="kv-chip" title="${escapeAttr(`${c.k} = ${c.v}`)}"><span class="kv-k">${escapeHtml(c.k)}</span><span class="kv-v mono tabular-nums">${escapeHtml(c.v)}</span></span>`
                : `<span class="kv-chip is-tag" title="${escapeAttr(c.text)}"><span class="kv-tag-text truncate">${escapeHtml(c.text)}</span></span>`
            )
            .join('')}
          ${extraMetricCount > 0 ? `<span class="kv-chip is-more mono tabular-nums" title="${escapeAttr(m.key_metric)}">+${extraMetricCount}</span>` : ''}
        </div>`
      : '';

  const summaryHtml = parsed?.summary
    ? `<div class="task-summary-text" title="${escapeAttr(parsed.summary)}">${escapeHtml(parsed.summary)}</div>`
    : envelope?.error
      ? `<div class="task-summary-text" style="color:var(--danger-text)">${escapeHtml(t('task.lastQueryError', { error: localizeBackendMessage(envelope.error) }))}</div>`
      : '';

  // Intervention callout banner (or confirmed failure callout)
  const hi = parsed?.human_intervention;
  const completedIso = taskCompleted ? getCompletedEtaIso(parsed, envelope) : null;
  const hiHandled =
    isInterventionHandled(iState, hi?.eta_iso, interventionReportTs) ||
    Boolean(completedIso && isInterventionHandled(iState, completedIso, interventionReportTs));
  const hiSnoozed = isInterventionSnoozed(iState, nowMs);
  let calloutHtml = '';

  if (isConfirmedFailed) {
    calloutHtml = `
      <div class="task-callout is-danger">
        <div class="task-callout-body">
          <div class="task-callout-head">
            <span class="task-callout-title">${escapeHtml(t('task.failedTitle'))}</span>
          </div>
          <div class="task-callout-reason" title="${escapeAttr(parsed?.risks_or_notes || parsed?.summary || '')}">${escapeHtml(parsed?.risks_or_notes || parsed?.summary || t('task.failedReasonFallback'))}</div>
        </div>
        <div class="task-callout-actions">
          <button type="button" class="btn btn-danger-tint btn-sm" data-action="open-drawer" data-pane-key="${escapeAttr(pin.paneKey)}">${escapeHtml(t('task.inspectDetails'))}</button>
        </div>
      </div>
    `;
  } else if (hi?.needed && !hiHandled && !hiSnoozed) {
    const hiEta = hi.eta_iso;
    const cd = hiEta ? formatCountdown(hiEta, nowMs) : null;
    const isNow =
      hi.urgency === 'now' ||
      (cd && cd.isOverdue) ||
      (!hiEta && effectiveStatus === 'waiting_human');
    const shortHiWindow =
      !hiEta && hi.eta_window && String(hi.eta_window).trim().length <= 24
        ? formatCompactEtaRange(hi.eta_window, null, nowMs)
        : '';
    calloutHtml = `
      <div class="task-callout ${isNow ? 'is-danger' : ''}">
        <div class="task-callout-body">
          <div class="task-callout-head">
            <span class="task-callout-title">${escapeHtml(t('task.interventionTitle'))}</span>
            ${
              hiEta
                ? `<span class="mono tabular-nums" data-countdown-iso="${escapeAttr(hiEta)}">${escapeHtml(cd.text)}</span>
                   <span class="task-callout-clock">(${escapeHtml(formatExactClock(hiEta, nowMs))})</span>`
                : shortHiWindow
                  ? `<span class="task-callout-clock">${escapeHtml(shortHiWindow)}</span>`
                  : ''
            }
          </div>
          <div class="task-callout-reason" title="${escapeAttr(hi.reason || '')}">${escapeHtml(hi.reason || t('task.interventionReasonFallback'))}</div>
        </div>
        <div class="task-callout-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-action="ack-handled" data-pane-key="${escapeAttr(pin.paneKey)}">${escapeHtml(t('task.ackHandled'))}</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="ack-snooze" data-pane-key="${escapeAttr(pin.paneKey)}" data-minutes="30">${escapeHtml(t('task.snooze30m'))}</button>
        </div>
      </div>
    `;
  }

  // Active SSE query progress strip (+ live smooth CSS-Grid expandable trace accordion)
  let queryStripHtml = '';
  if (isQuerying) {
    const startedMs = parseIsoMs(qState.startedAt);
    const elapsedSec = startedMs ? Math.max(0, Math.floor((nowMs - startedMs) / 1000)) : 0;
    const qMode = t('common.bgAnalysis');
    const liveTrace = Array.isArray(qState.trace) ? qState.trace : [];
    queryStripHtml = `
      <div class="query-progress-wrap">
        <div class="query-progress-strip">
          <span class="spinner"></span>
          <span>${escapeHtml(qMode)}</span>
          <span class="query-progress-step">${escapeHtml(normalizeAnalysisLabel(qState.step) || t('common.runningStepFallback'))}</span>
          ${qState.startedAt ? `<span class="query-progress-elapsed" data-elapsed-iso="${escapeAttr(qState.startedAt)}">${elapsedSec}s</span>` : ''}
          <button type="button" class="trace-inline-btn ${traceExpanded ? 'is-open' : ''}" data-action="toggle-trace" data-pane-key="${escapeAttr(pin.paneKey)}" aria-expanded="${traceExpanded ? 'true' : 'false'}"><span class="trace-toggle-label">${escapeHtml(traceExpanded ? t('task.traceCollapse') : t('task.traceExpand'))}</span>${CHEVRON_DOWN_SVG}</button>
        </div>
        <div class="ui-accordion-inline trace-accordion ${traceExpanded ? 'is-open' : ''}" data-trace-pane="${escapeAttr(pin.paneKey)}">
          <div class="ui-accordion-body">
            <div class="ui-accordion-inner">
              ${renderTraceTimeline(liveTrace, qState.step || t('common.runningStepFallback'))}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  const savedTraceHtml =
    !isQuerying && savedTrace.length > 0
      ? `<div class="ui-accordion-inline trace-accordion ${traceExpanded ? 'is-open' : ''}" data-trace-pane="${escapeAttr(pin.paneKey)}">
          <div class="ui-accordion-body">
            <div class="ui-accordion-inner">
              ${renderTraceTimeline(savedTrace)}
            </div>
          </div>
        </div>`
      : '';

  const autoVal = Number(pin.autoQueryMinutes) || 0;
  const autoOpt = getAutoQueryOption(autoVal);

  const needsAttention = Boolean(hi?.needed && !hiHandled && !hiSnoozed);
  const statusEdgeCls =
    isConfirmedFailed
      ? 'is-status-failed'
      : needsAttention || effectiveStatus === 'waiting_human'
        ? 'is-status-waiting'
        : effectiveStatus === 'running'
          ? 'is-status-running'
          : taskCompleted
            ? 'is-status-completed'
            : 'is-status-idle';

  const cardCls = [
    'task-card',
    statusEdgeCls,
    isConfirmedFailed ? 'has-danger' : needsAttention ? 'has-alert' : '',
    isQuerying ? 'is-querying' : '',
    isFreshReport ? 'report-fresh-flash' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return `
    <div class="${cardCls}" data-pane-key="${escapeAttr(pin.paneKey)}">
      <div class="task-head">
        <div class="task-head-top">
          <button type="button" class="task-title-btn" data-action="open-drawer" data-pane-key="${escapeAttr(pin.paneKey)}" title="${escapeAttr(taskName)}">${escapeHtml(taskName)}</button>
          <div class="task-head-status">
            <span class="pill ${statusPill.cls}">${escapeHtml(statusPill.label)}</span>
            ${etaPillHtml}
          </div>
        </div>
        <div class="task-head-meta">
          <div class="task-meta-left">
            <span class="target-chip" title="${escapeAttr(pin.trainTarget ? t('task.targetPairTitle', { target: pin.target, trainTarget: pin.trainTarget }) : t('task.targetSingleTitle', { target: pin.target }))}">${escapeHtml(pin.trainTarget ? `${pin.target} → ${pin.trainTarget}` : pin.target)}</span>
            ${gpuChipsHtml}
            <span class="agent-badge">${escapeHtml(agentType)}</span>
            ${paneTel?.agentBusy ? `<span class="pill pill-info" title="${escapeAttr(t('task.agentBusyTitle'))}">${escapeHtml(t('common.busy'))}</span>` : ''}
            ${supHtml}
          </div>
          <div class="task-meta-right">
            ${freshnessMetaHtml}
            ${traceToggleChipHtml}
          </div>
        </div>
      </div>

      <div class="task-body">
        ${queryStripHtml}
        ${savedTraceHtml}
        ${stepperHtml}
        ${kpiGridHtml}
        ${metricChipsHtml}
        ${summaryHtml}
        ${calloutHtml}
      </div>

      <div class="task-footer">
        <div class="task-footer-left">
          <button type="button" class="btn btn-accent-tint btn-sm" data-action="query-pane" data-pane-key="${escapeAttr(pin.paneKey)}" title="${escapeAttr(t('task.queryPaneTitle'))}" ${isQuerying ? 'disabled' : ''}>${escapeHtml(t('gantt.queryCurrent'))}</button>
          <button type="button"
                  class="ui-select-trigger ${autoVal > 0 ? 'is-scheduled' : ''}"
                  data-action="open-auto-query-menu"
                  data-pane-key="${escapeAttr(pin.paneKey)}"
                  data-value="${autoVal}"
                  aria-haspopup="listbox"
                  aria-expanded="false"
                  aria-controls="ui-select-menu"
                  title="${escapeAttr(t('autoQuery.triggerTitle', { menu: autoOpt.menuLabel, hint: autoOpt.hint }))}">
            ${CLOCK_SM_SVG}
            <span class="ui-select-label">${escapeHtml(t('autoQuery.labelPrefix'))}<strong class="ui-select-val">${escapeHtml(autoOpt.shortLabel)}</strong></span>
            ${SELECT_CHEVRON_SVG}
          </button>
        </div>
        <div class="task-footer-right">
          <button type="button" class="btn btn-secondary btn-sm task-footer-btn" data-action="copy-attach" data-host="${escapeAttr(pin.host)}" data-target="${escapeAttr(pin.target)}" title="${escapeAttr(buildTmuxAttachCommand(pin.host, pin.target))}">${escapeHtml(t('task.copyAttach'))}</button>
          <button type="button" class="btn btn-secondary btn-sm task-footer-btn" data-action="open-drawer" data-pane-key="${escapeAttr(pin.paneKey)}">${escapeHtml(t('common.details'))}</button>
        </div>
      </div>
    </div>
  `;
}

// ============================================================================
// Topbar All-Host GPU Glance Popover (#122)
// ============================================================================

export function renderGpuOverviewPopover(state, nowMs = Date.now()) {
  const servers = (state?.config?.servers || []).filter((s) => s.enabled !== false);
  const pinnedAll = state?.config?.pinnedPanes || [];
  const reports = state?.reports || {};
  const telemetry = state?.telemetry || {};

  // Map host::gpuIdx -> bound task names
  const boundMap = new Map();
  for (const pin of pinnedAll) {
    const parsed = getReportParsed(reports[pin.paneKey]);
    if (!parsed || !Array.isArray(parsed.gpu_indices)) continue;
    const taskName = parsed.task_name || pin.label || pin.target;
    for (const idx of parsed.gpu_indices) {
      const k = `${pin.host}::${idx}`;
      if (!boundMap.has(k)) boundMap.set(k, []);
      boundMap.get(k).push(taskName);
    }
  }

  let totalGpus = 0;
  let totalIdle = 0;
  let onlineHosts = 0;

  const hostRowsHtml = servers
    .map((srv) => {
      const host = srv.host;
      const tel = telemetry[host];
      const reachable = tel ? Boolean(tel.reachable) : null;
      const gpus = Array.isArray(tel?.gpus) ? tel.gpus : [];
      if (reachable) onlineHosts += 1;

      let hostIdle = 0;
      const chipsHtml = gpus
        .map((g) => {
          const util = Number.isFinite(g.utilPct) ? Math.round(g.utilPct) : 0;
          const memUsed = Number.isFinite(g.memUsedMiB) ? g.memUsedMiB : 0;
          const memTotal = Number.isFinite(g.memTotalMiB) ? g.memTotalMiB : 0;
          const memPct = memTotal > 0 ? Math.min(100, Math.round((memUsed / memTotal) * 100)) : 0;
          const isIdle = util < 5 && memUsed < 2000;
          if (isIdle) hostIdle += 1;

          const boundTasks = boundMap.get(`${host}::${g.index}`) || [];
          const isBound = boundTasks.length > 0;
          const procs = Array.isArray(g.processes) ? g.processes : [];
          const procLines = procs
            .slice(0, 3)
            .map((p) => `${p.user || 'proc'} · ${shortCmd(p.cmd)} (${formatGiB(p.memMiB)}G)`);

          const tipParts = [
            `${host} · GPU ${g.index}${g.name ? ` (${g.name})` : ''}`,
            t('gov.tipStats', {
              util,
              used: formatGiB(memUsed),
              total: formatGiB(memTotal),
              temp: g.tempC ?? '--',
            }),
          ];
          if (isBound) tipParts.push(t('gov.tipTasks', { tasks: boundTasks.join(', ') }));
          if (procLines.length > 0) tipParts.push(t('gov.tipProcs', { procs: procLines.join('; ') }));
          else if (isIdle) tipParts.push(t('gov.tipIdleAvailable'));

          const totalGiBInt = memTotal > 0 ? Math.round(memTotal / 1024) : 0;
          const vramText = isIdle
            ? `${util}% · ${formatGiB(memUsed)}G`
            : `${formatGiB(memUsed)}/${totalGiBInt || formatGiB(memTotal)}G`;

          const utilFillCls = isIdle
            ? 'fill-util-idle'
            : util >= 60
              ? 'fill-util-active'
              : 'fill-util-mid';
          const vramFillCls = memPct >= 92 ? 'fill-vram-high' : 'fill-vram';
          const chipCls = ['gov-gpu-chip', isIdle ? 'is-idle' : 'is-active', isBound ? 'is-bound' : '']
            .filter(Boolean)
            .join(' ');

          return `
            <button type="button"
                    class="${chipCls}"
                    data-action="gpu-overview-jump"
                    data-host="${escapeAttr(host)}"
                    title="${escapeAttr(tipParts.join('\n'))}">
              <div class="gov-chip-top">
                <span class="gov-chip-idx mono">G${g.index}${isBound ? '<i class="gov-bound-dot" aria-hidden="true"></i>' : ''}</span>
                <span class="gov-chip-stat mono tabular-nums">${isIdle ? escapeHtml(t('common.idle')) : `${util}%`}</span>
              </div>
              <div class="gov-chip-vram mono tabular-nums">${escapeHtml(vramText)}</div>
              <div class="gov-chip-bars" aria-hidden="true">
                <span class="gov-mini-track"><i class="gov-mini-fill ${utilFillCls}" style="width:${util}%"></i></span>
                <span class="gov-mini-track"><i class="gov-mini-fill ${vramFillCls}" style="width:${memPct}%"></i></span>
              </div>
            </button>
          `;
        })
        .join('');

      if (reachable) {
        totalGpus += gpus.length;
        totalIdle += hostIdle;
      }

      const dotCls = reachable === true ? 'dot-ok' : reachable === false ? 'dot-danger' : 'dot-muted';
      const hostPill =
        reachable === false
          ? `<span class="pill pill-danger">${escapeHtml(t('common.offline'))}</span>`
          : gpus.length === 0
            ? `<span class="pill pill-neutral">${escapeHtml(t('gov.waitingCollect'))}</span>`
            : hostIdle > 0
              ? `<span class="pill pill-ok tabular-nums">${escapeHtml(t('gov.hostIdle', { idle: hostIdle, total: gpus.length }))}</span>`
              : `<span class="pill pill-neutral tabular-nums">${escapeHtml(t('gov.hostFull', { total: gpus.length }))}</span>`;

      const errDisplay = localizeBackendMessage(tel?.error, 'gov.sshUnreachable');
      const bodyHtml =
        reachable === false
          ? `<div class="gov-offline-note truncate" title="${escapeAttr(errDisplay)}">${escapeHtml(t('gov.hostOffline', { error: errDisplay }))}</div>`
          : gpus.length === 0
            ? `<div class="gov-offline-note">${escapeHtml(t('gov.noTelemetry'))}</div>`
            : `<div class="gov-gpu-grid" data-gpu-count="${gpus.length}">${chipsHtml}</div>`;

      return `
        <div class="gov-host-row" data-overview-host="${escapeAttr(host)}">
          <div class="gov-host-head">
            <button type="button" class="gov-host-btn" data-action="gpu-overview-jump" data-host="${escapeAttr(host)}" title="${escapeAttr(t('gov.jumpHost', { host }))}">
              <span class="status-dot ${dotCls}"></span>
              <span class="gov-host-name mono">${escapeHtml(host)}</span>
              ${srv.label && srv.label !== host ? `<span class="gov-host-label truncate">${escapeHtml(srv.label)}</span>` : ''}
            </button>
            <div class="gov-host-meta">
              ${tel?.collectedAt ? `<span class="gov-host-age tabular-nums">${escapeHtml(formatRelativeAge(tel.collectedAt, nowMs))}</span>` : ''}
              ${hostPill}
            </div>
          </div>
          ${bodyHtml}
        </div>
      `;
    })
    .join('');

  const summaryBadge =
    totalIdle > 0
      ? `<span class="pill pill-ok gov-summary-pill tabular-nums">${escapeHtml(t('gov.idleCount', { n: totalIdle }))}</span>`
      : totalGpus > 0
        ? `<span class="pill pill-neutral gov-summary-pill tabular-nums">${escapeHtml(t('gov.allBusy', { n: totalGpus, total: totalGpus }))}</span>`
        : `<span class="pill pill-neutral gov-summary-pill">${escapeHtml(t('gov.noOnlineGpu'))}</span>`;

  return `
    <div class="gov-head">
      <div class="gov-head-left">
        <span class="gov-title">${escapeHtml(t('gov.title'))}</span>
        ${summaryBadge}
        <span class="gov-host-count mono tabular-nums">${escapeHtml(t('gov.onlineHosts', { online: onlineHosts, total: servers.length }))}</span>
      </div>
      <span class="gov-hint">${escapeHtml(t('gov.hint'))}</span>
    </div>
    <div class="gov-body">
      ${hostRowsHtml || `<div class="gov-offline-note">${escapeHtml(t('gov.empty'))}</div>`}
    </div>
  `;
}

// ============================================================================
// GPU Fixed Popover & Single-Line Click-to-Copy Process Table (#175)
// ============================================================================

function normalizeGpuProcType(rawType) {
  const type = String(rawType || 'C').trim().toUpperCase();
  if (type === 'C+G' || type === 'G+C') return { label: 'C+G', cls: 'is-hybrid', title: t('gpuPop.typeHybrid') };
  if (type === 'G') return { label: 'G', cls: 'is-graphics', title: t('gpuPop.typeGraphics') };
  return { label: 'C', cls: 'is-compute', title: t('gpuPop.typeCompute') };
}

function sortGpuProcesses(processes) {
  const list = Array.isArray(processes) ? processes.slice() : [];
  list.sort((a, b) => {
    const aMem = Number.isFinite(a?.memMiB) ? a.memMiB : -1;
    const bMem = Number.isFinite(b?.memMiB) ? b.memMiB : -1;
    if (bMem !== aMem) return bMem - aMem;
    return Number(a?.pid || 0) - Number(b?.pid || 0);
  });
  return list;
}

export function renderGpuProcessTable(processes) {
  const procs = sortGpuProcesses(processes);
  if (procs.length === 0) {
    return `<div class="gpu-proc-empty">${escapeHtml(t('gpuPop.noProcs'))}</div>`;
  }
  return `
    <table class="data-table gpu-proc-table">
      <colgroup>
        <col class="col-pid">
        <col class="col-type">
        <col class="col-user">
        <col class="col-mem">
        <col class="col-etime">
        <col class="col-cmd">
      </colgroup>
      <thead>
        <tr>
          <th>PID</th>
          <th class="gpu-proc-type-th">${escapeHtml(t('gpuPop.colType'))}</th>
          <th>${escapeHtml(t('gpuPop.colUser'))}</th>
          <th class="num">${escapeHtml(t('gpuPop.colMem'))}</th>
          <th class="num gpu-proc-etime-th">${escapeHtml(t('gpuPop.colElapsed'))}</th>
          <th>${escapeHtml(t('gpuPop.colCmd'))}</th>
        </tr>
      </thead>
      <tbody>
        ${procs
          .map((p) => {
            const typeMeta = normalizeGpuProcType(p?.type);
            const cmdText = String(p?.cmd || p?.processName || '-').trim() || '-';
            const pidStr = p?.pid !== undefined && p?.pid !== null ? String(p.pid) : '';
            const memStr = Number.isFinite(p?.memMiB) ? `${formatGiB(p.memMiB)}G` : '-';
            const userStr = p?.user || '-';
            const etimeStr = p?.etime || '-';
            const rowTitle = t('gpuPop.copyCmdTitle', { cmd: cmdText, pid: pidStr || '-' });
            return `
              <tr class="gpu-proc-row"
                  data-action="copy-proc-cmd"
                  data-cmd="${escapeAttr(cmdText)}"
                  data-pid="${escapeAttr(pidStr)}"
                  role="button"
                  tabindex="0"
                  title="${escapeAttr(rowTitle)}">
                <td class="mono tabular-nums gpu-proc-pid-cell">${escapeHtml(pidStr || '-')}</td>
                <td class="gpu-proc-type-cell"><span class="gpu-proc-type ${typeMeta.cls}" title="${escapeAttr(typeMeta.title)}">${escapeHtml(typeMeta.label)}</span></td>
                <td class="mono gpu-proc-user-cell" title="${escapeAttr(userStr)}">${escapeHtml(userStr)}</td>
                <td class="num mono tabular-nums gpu-proc-mem-cell">${escapeHtml(memStr)}</td>
                <td class="num mono tabular-nums gpu-proc-etime-cell">${escapeHtml(etimeStr)}</td>
                <td class="gpu-proc-cmd-cell">
                  <div class="gpu-proc-cmd-wrap">
                    <span class="gpu-proc-cmd-text mono">${escapeHtml(cmdText)}</span>
                    <span class="gpu-proc-copy-icon" aria-hidden="true">${COPY_SM_SVG}</span>
                  </div>
                </td>
              </tr>
            `;
          })
          .join('')}
      </tbody>
    </table>
  `;
}

export function renderGpuPopover({ host, gpu, boundTasks = [], hasFailedTask = false }) {
  const procs = sortGpuProcesses(gpu.processes);
  const procsHtml = renderGpuProcessTable(procs);

  const boundHtml =
    boundTasks.length > 0
      ? `<div class="gpu-pop-bound">
          <span class="field-hint">${escapeHtml(t('gpuPop.boundTasks'))}</span>
          ${boundTasks
            .map(
              (bt) =>
                `<button type="button" class="chip-btn" data-action="open-drawer" data-pane-key="${escapeAttr(bt.paneKey)}">${escapeHtml(bt.taskName)}</button>`
            )
            .join('')}
        </div>`
      : '';

  return `
    <div class="gpu-pop-top">
      <div class="gpu-pop-head">
        <div class="gpu-pop-title-group">
          <span class="mono gpu-pop-title">${escapeHtml(host)} · GPU ${gpu.index}</span>
          ${gpu.name ? `<span class="field-hint truncate gpu-pop-model" title="${escapeAttr(gpu.name)}">${escapeHtml(gpu.name)}</span>` : ''}
        </div>
        <div class="form-row" style="flex-shrink:0">
          ${hasFailedTask ? `<span class="pill pill-danger">${escapeHtml(t('queue.badgeFailed'))}</span>` : ''}
          <button type="button" class="btn btn-icon-ghost" data-action="close-gpu-popover" aria-label="${escapeAttr(t('common.close'))}">${CLOSE_SVG}</button>
        </div>
      </div>
      <div class="gpu-pop-summary">
        <div class="gpu-pop-stats">
          <div class="stat-kv">
            <span class="stat-k">${escapeHtml(t('gpuPop.statUtil'))}</span>
            <span class="stat-v tabular-nums">${Math.round(gpu.utilPct || 0)}%</span>
          </div>
          <div class="stat-kv">
            <span class="stat-k">${escapeHtml(t('gpuPop.statVram'))}</span>
            <span class="stat-v tabular-nums">${formatGiB(gpu.memUsedMiB)}/${formatGiB(gpu.memTotalMiB)}G</span>
          </div>
          <div class="stat-kv">
            <span class="stat-k">${escapeHtml(t('gpuPop.statTemp'))}</span>
            <span class="stat-v tabular-nums">${gpu.tempC ?? '--'}°C</span>
          </div>
          <div class="stat-kv">
            <span class="stat-k">${escapeHtml(t('gpuPop.statPower'))}</span>
            <span class="stat-v tabular-nums">${Math.round(gpu.powerW || 0)}/${Math.round(gpu.powerLimitW || 0)}W</span>
          </div>
        </div>
        ${boundHtml}
      </div>
      <div class="gpu-pop-proc-bar">
        <div class="gpu-pop-proc-bar-left">
          <span class="gpu-pop-proc-title">${escapeHtml(t('gpuPop.activeProcs'))}</span>
          <span class="pill pill-neutral tabular-nums">${procs.length}</span>
        </div>
        <span class="gpu-pop-hint">${escapeHtml(t('gpuPop.copyHint'))}</span>
      </div>
    </div>
    <div class="gpu-popover-body">
      ${procsHtml}
    </div>
  `;
}

// ============================================================================
// Slide-Over Task Detail Drawer
// ============================================================================

export function renderDetailDrawer(
  paneKey,
  state,
  nowMs = Date.now(),
  { queryMode = 'readonly', openAccordions = null } = {}
) {
  const pin = (state?.config?.pinnedPanes || []).find((p) => p.paneKey === paneKey);
  if (!pin) {
    return `
      <div class="drawer-header">
        <h2 class="drawer-title">${escapeHtml(t('drawer.notFound'))}</h2>
        <button type="button" class="btn btn-icon-ghost" data-action="close-drawer" aria-label="${escapeAttr(t('common.close'))}">${CLOSE_SVG}</button>
      </div>
    `;
  }

  const envelope = state?.reports?.[paneKey];
  const parsed = getReportParsed(envelope);
  const qState = state?.queryStatus?.[paneKey];
  const iState = state?.interventionStates?.[paneKey];
  const hostTel = state?.telemetry?.[pin.host];
  const paneTel = findPaneTelemetry(state, pin.host, pin.target, paneKey);
  const isQuerying = qState?.state === 'running';
  const taskName = parsed?.task_name || pin.label || pin.target;
  const attachCmd = buildTmuxAttachCommand(pin.host, pin.target);

  const effectiveStatus = getEffectiveStatus(parsed);
  const stMeta = (effectiveStatus && getStatusMeta(effectiveStatus)) || {
    label: t('status.unqueried'),
    cls: 'pill-neutral',
  };

  // Completed Banner (for finished tasks without a separate human_intervention form) + Intervention Section
  const hi = parsed?.human_intervention;
  const reportTs = getReportTimestampIso(parsed, envelope);
  const reportTsMs = parseIsoMs(reportTs);
  const taskCompleted = isTaskCompleted(parsed);
  const completedEtaIso = taskCompleted ? getCompletedEtaIso(parsed, envelope) : null;
  const hiHandled =
    isInterventionHandled(iState, hi?.eta_iso, reportTs) ||
    Boolean(completedEtaIso && isInterventionHandled(iState, completedEtaIso, reportTs));
  const completedHandled =
    isInterventionHandled(iState, completedEtaIso, reportTs) ||
    Boolean(hi?.eta_iso && isInterventionHandled(iState, hi.eta_iso, reportTs));
  const hiSnoozed = isInterventionSnoozed(iState, nowMs);
  const hiCd = hi?.eta_iso ? formatCountdown(hi.eta_iso, nowMs) : null;
  const isRelevantIState =
    hiHandled ||
    hiSnoozed ||
    Boolean(
      iState?.status === 'open' &&
        parseIsoMs(iState.updatedAt) !== null &&
        (reportTsMs === null || parseIsoMs(iState.updatedAt) >= reportTsMs - 5000)
    );
  const hiNoteValue = isRelevantIState ? iState?.note || '' : '';

  const completedBannerHtml =
    taskCompleted && !hi?.needed
      ? `
        <section class="drawer-completed-banner" id="drawer-completed-sec">
          <div class="drawer-completed-info">
            <div class="drawer-completed-head">
              <span class="pill pill-ok urgent-badge is-completed">${escapeHtml(t('drawer.completedPill'))}</span>
              ${completedEtaIso ? `<span class="mono field-hint tabular-nums">${escapeHtml(t('drawer.completedAt', { clock: formatExactClock(completedEtaIso, nowMs) }))}</span>` : ''}
            </div>
            <div class="drawer-completed-summary">${escapeHtml(parsed?.summary || t('gantt.doneDefaultSummary'))}</div>
          </div>
          <div class="drawer-completed-actions">
            ${
              completedHandled
                ? `<span class="pill pill-ok">${escapeHtml(t('drawer.acked'))}</span>
                   <button type="button" class="btn btn-ghost btn-sm" data-action="ack-reopen" data-pane-key="${escapeAttr(paneKey)}">${escapeHtml(t('drawer.reopenRemind'))}</button>`
                : `<button type="button" class="btn btn-ok-tint btn-sm" data-action="ack-handled" data-pane-key="${escapeAttr(paneKey)}">${escapeHtml(t('drawer.markAcked'))}</button>`
            }
          </div>
        </section>
      `
      : '';

  const showInterventionSec = Boolean(hi?.needed || (!taskCompleted && (hiHandled || hiSnoozed)));
  const countdownPrefix = t('drawer.countdownPrefix');
  const hiTimeHtml = hi?.eta_iso
    ? `${escapeHtml(formatExactClock(hi.eta_iso, nowMs))} · <strong data-countdown-iso="${escapeAttr(hi.eta_iso)}" data-countdown-prefix="${escapeAttr(countdownPrefix)}">${escapeHtml(hiCd.isOverdue ? hiCd.text : `${countdownPrefix}${hiCd.text}`)}</strong>${
        hi?.eta_window
          ? ` (<span title="${escapeAttr(hi.eta_window)}">${escapeHtml(formatCompactEtaRange(hi.eta_window, hi.eta_iso, nowMs))}</span>)`
          : ''
      }`
    : hi?.eta_window
      ? `<span title="${escapeAttr(hi.eta_window)}">${escapeHtml(formatCompactEtaRange(hi.eta_window, null, nowMs))}</span>`
      : '--';

  const interventionHtml =
    showInterventionSec
      ? `
        <section class="section-block" id="drawer-intervention-sec">
          <h3 class="section-heading">
            <span>${escapeHtml(t('drawer.interventionHeading'))}</span>
            ${
              hiHandled
                ? `<span class="pill pill-ok">${escapeHtml(t('task.ackHandled'))}</span>`
                : hiSnoozed
                  ? `<span class="pill pill-neutral">${escapeHtml(t('drawer.snoozedUntil', { clock: formatExactClock(iState.snoozeUntil, nowMs) }))}</span>`
                  : hi?.needed
                    ? `<span class="pill ${hi.urgency === 'now' || (hiCd && hiCd.isOverdue) ? 'pill-danger' : 'pill-warn'}">${escapeHtml(hi.urgency === 'now' || (hiCd && hiCd.isOverdue) ? t('drawer.interveneNow') : t('drawer.intervenePlanned'))}</span>`
                    : ''
            }
          </h3>
          <div class="kv-grid">
            <span class="kv-k">${escapeHtml(t('drawer.etaTime'))}</span>
            <span class="kv-v mono tabular-nums">
              ${hiTimeHtml}
            </span>
            <span class="kv-k">${escapeHtml(t('drawer.reason'))}</span>
            <span class="kv-v">${escapeHtml(hi?.reason || '--')}</span>
            ${
              Array.isArray(hi?.decision_options) && hi.decision_options.length > 0
                ? `<span class="kv-k">${escapeHtml(t('drawer.options'))}</span>
                   <div class="kv-v">
                     <ol class="decision-list">
                       ${hi.decision_options.map((o) => `<li>${escapeHtml(o)}</li>`).join('')}
                     </ol>
                   </div>`
                : ''
            }
          </div>
          <div class="ack-form">
            <input type="text" class="input" id="drawer-ack-note" placeholder="${escapeAttr(t('drawer.notePlaceholder'))}" value="${escapeAttr(hiNoteValue)}">
            <div class="ack-btn-row">
              <button type="button" class="btn btn-primary btn-sm" data-action="drawer-ack" data-status="handled" data-pane-key="${escapeAttr(paneKey)}">${escapeHtml(t('drawer.markHandled'))}</button>
              <button type="button" class="btn btn-secondary btn-sm" data-action="drawer-ack" data-status="snoozed" data-minutes="30" data-pane-key="${escapeAttr(paneKey)}">${escapeHtml(t('task.snooze30m'))}</button>
              <button type="button" class="btn btn-secondary btn-sm" data-action="drawer-ack" data-status="snoozed" data-minutes="120" data-pane-key="${escapeAttr(paneKey)}">${escapeHtml(t('drawer.snooze2h'))}</button>
              ${
                hiHandled || hiSnoozed
                  ? `<button type="button" class="btn btn-ghost btn-sm" data-action="drawer-ack" data-status="open" data-pane-key="${escapeAttr(paneKey)}">${escapeHtml(t('drawer.reopenPending'))}</button>`
                  : ''
              }
            </div>
          </div>
        </section>
      `
      : '';

  // Stage Table (running stages live-synced with Gantt timeline, #205)
  const stages = Array.isArray(parsed?.stages) ? parsed.stages : [];
  const drawerTimeline = parsed ? resolveStageTimeline(stages, parsed, nowMs) : [];
  const stagesHtml =
    stages.length > 0
      ? `
        <section class="section-block">
          <h3 class="section-heading"><span>${escapeHtml(t('drawer.stagesHeading', { n: stages.length }))}</span></h3>
          <div class="drawer-table-wrap">
            <table class="data-table drawer-stage-table">
              <thead>
                <tr>
                  <th>${escapeHtml(t('drawer.colStage'))}</th>
                  <th>${escapeHtml(t('drawer.colStatus'))}</th>
                  <th class="num">${escapeHtml(t('drawer.colProgress'))}</th>
                  <th class="num">${escapeHtml(t('drawer.colEta'))}</th>
                  <th>${escapeHtml(t('drawer.colNote'))}</th>
                </tr>
              </thead>
              <tbody>
                ${stages
                  .map((s, idx) => {
                    const sStatus = s.status || 'pending';
                    const win = drawerTimeline[idx] || null;
                    const hasLiveWin =
                      sStatus === 'running' &&
                      win &&
                      Number.isFinite(win.startMs) &&
                      Number.isFinite(win.endMs) &&
                      win.endMs > win.startMs;
                    const livePct = Math.round(computeLiveStagePct(s, win, nowMs));
                    const pctCellHtml = hasLiveWin
                      ? `<span data-live-stage-pct="1" data-start-ms="${Math.round(win.startMs)}" data-end-ms="${Math.round(win.endMs)}">${livePct}%</span>`
                      : sStatus === 'done'
                        ? '100%'
                        : sStatus === 'skipped'
                          ? '--'
                          : Number.isFinite(s.progress_pct)
                            ? `${Math.round(s.progress_pct)}%`
                            : '--';
                    const pillCls =
                      sStatus === 'done'
                        ? 'pill-ok'
                        : sStatus === 'running'
                          ? 'pill-accent'
                          : sStatus === 'blocked' || sStatus === 'failed'
                            ? 'pill-danger'
                            : 'pill-neutral';
                    const humanTag = getStageHumanTagState(s, idx, stages, parsed, iState, reportTs);
                    return `
                      <tr>
                        <td>
                          <div class="drawer-stage-name">${escapeHtml(s.name || s.id)}</div>
                          ${humanTag ? `<span class="drawer-stage-human-tag is-${escapeAttr(humanTag.state)}" title="${escapeAttr(humanTag.title)}">${escapeHtml(humanTag.longText)}</span>` : ''}
                        </td>
                        <td><span class="pill ${pillCls}">${escapeHtml(getStageLabel(sStatus))}</span></td>
                        <td class="num">${pctCellHtml}</td>
                        <td class="num">${s.eta_iso ? escapeHtml(formatExactClock(s.eta_iso, nowMs)) : Number.isFinite(s.duration_hours) ? `~${formatDurationShort(s.duration_hours)}` : '--'}</td>
                        <td>${escapeHtml(s.note || '-')}</td>
                      </tr>
                    `;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        </section>
      `
      : '';

  // Bound GPU Live Processes (single-line click-to-copy rows matching #gpu-popover, #175)
  const boundIndices = Array.isArray(parsed?.gpu_indices) ? parsed.gpu_indices : [];
  const boundGpus = (hostTel?.gpus || []).filter((g) => boundIndices.includes(g.index));
  const gpuHtml =
    boundGpus.length > 0
      ? `
        <section class="section-block">
          <h3 class="section-heading">
            <span>${escapeHtml(t('drawer.boundGpuHeading', { gpus: boundIndices.map((i) => `GPU ${i}`).join(', ') }))}</span>
            <span class="gpu-pop-hint">${escapeHtml(t('gpuPop.copyHint'))}</span>
          </h3>
          <div class="drawer-gpu-list">
            ${boundGpus
              .map((g) => {
                const gProcs = sortGpuProcesses(g.processes);
                return `
                  <div class="drawer-gpu-card">
                    <div class="drawer-gpu-card-head">
                      <span class="mono drawer-gpu-id">GPU ${g.index}</span>
                      <span class="drawer-gpu-stat mono tabular-nums">${escapeHtml(t('drawer.gpuUtil', { n: Math.round(g.utilPct || 0) }))}</span>
                      <span class="drawer-gpu-stat mono tabular-nums">${escapeHtml(t('drawer.gpuVram', { used: formatGiB(g.memUsedMiB), total: formatGiB(g.memTotalMiB) }))}</span>
                      ${g.tempC !== null && g.tempC !== undefined ? `<span class="drawer-gpu-stat mono tabular-nums">${g.tempC}°C</span>` : ''}
                      <span class="pill pill-neutral tabular-nums" style="margin-left:auto">${escapeHtml(t('drawer.procCount', { n: gProcs.length }))}</span>
                    </div>
                    <div class="drawer-gpu-proc-wrap">
                      ${renderGpuProcessTable(gProcs)}
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        </section>
      `
      : '';

  // Live tmux preview + pane configuration
  const previewText = Array.isArray(paneTel?.previewLines) && paneTel.previewLines.length > 0
    ? paneTel.previewLines.join('\n')
    : t('drawer.noPreview');

  const autoVal = Number(pin.autoQueryMinutes) || 0;
  const autoOpts = getAutoQueryOptionsLocalized().map(
    (o) => `<option value="${o.value}" ${o.value === autoVal ? 'selected' : ''}>${escapeHtml(o.label)}</option>`
  ).join('');

  const drawerModePill = renderReportModePill(envelope?.mode, false);
  const drawerCtxLabels = getContextSourceLabels(envelope?.meta);
  const drawerMetaTip = formatMetaTooltip(envelope?.meta);
  const drawerCtxPillsHtml = drawerCtxLabels
    .map(
      (label) =>
        `<span class="ctx-pill" title="${escapeAttr(drawerMetaTip || t('ctx.sourcesFallback'))}">${escapeHtml(label)}</span>`
    )
    .join('');

  const etaPrefixDrawer = t('task.etaPrefix');

  return `
    <div class="drawer-header">
      <div style="min-width:0">
        <h2 class="drawer-title truncate">${escapeHtml(taskName)}</h2>
        <div class="drawer-sub">
          <span class="host-tag">${escapeHtml(pin.host)}</span>
          <span class="target-chip">${escapeHtml(pin.target)}</span>
          <span class="pill ${stMeta.cls}">${escapeHtml(stMeta.label)}</span>
          ${drawerModePill}
          ${drawerCtxPillsHtml}
          ${paneTel?.agentType ? `<span class="agent-badge">${escapeHtml(paneTel.agentType)}</span>` : ''}
          ${paneTel?.vimMode && paneTel.vimMode !== 'unknown' ? `<span class="pill pill-neutral">vim: ${escapeHtml(paneTel.vimMode)}</span>` : ''}
        </div>
      </div>
      <button type="button" class="btn btn-icon-ghost" data-action="close-drawer" aria-label="${escapeAttr(t('drawer.closeAria'))}">${CLOSE_SVG}</button>
    </div>

    <div class="drawer-toolbar">
      <button type="button" class="btn btn-primary btn-sm" data-action="query-pane" data-pane-key="${escapeAttr(paneKey)}" title="${escapeAttr(t('gantt.queryCurrentTitle'))}" ${isQuerying ? 'disabled' : ''}>${escapeHtml(t('gantt.queryCurrent'))}</button>
      <button type="button" class="btn btn-ghost btn-sm" data-action="copy-attach" data-host="${escapeAttr(pin.host)}" data-target="${escapeAttr(pin.target)}">${escapeHtml(t('drawer.copyTmuxAttach'))}</button>
      <button type="button" class="btn btn-danger-tint btn-sm" style="margin-left:auto" data-action="unpin-pane" data-pane-key="${escapeAttr(paneKey)}">${escapeHtml(t('drawer.unpin'))}</button>
    </div>

    <div class="drawer-body">
      ${
        isQuerying
          ? `<div class="query-progress-strip">
              <span class="spinner"></span>
              <span>${escapeHtml(t('common.bgAnalysis'))}</span>
              <span class="query-progress-step">${escapeHtml(normalizeAnalysisLabel(qState.step) || t('common.runningStepFallback'))}</span>
            </div>`
          : ''
      }

      ${completedBannerHtml}
      ${interventionHtml}

      <section class="section-block">
        <h3 class="section-heading"><span>${escapeHtml(t('drawer.overviewHeading'))}</span></h3>
        <div class="kv-grid">
          <span class="kv-k">${escapeHtml(t('drawer.projectDir'))}</span>
          <span class="kv-v mono" style="font-size:11px">${escapeHtml(parsed?.project || paneTel?.cwd || '--')}</span>
          <span class="kv-k">${escapeHtml(taskCompleted ? t('drawer.finishTime') : t('drawer.overallEta'))}</span>
          <span class="kv-v mono tabular-nums">
            ${(() => {
              if (taskCompleted) {
                return completedEtaIso
                  ? `${escapeHtml(formatExactClock(completedEtaIso, nowMs))}${escapeHtml(t('drawer.completedSuffix'))}`
                  : escapeHtml(t('status.completed'));
              }
              const drawerOverallEtaIso = getSanitizedOverallEtaIso(parsed, reportTsMs);
              const rangeClean =
                parsed?.overall_eta_range &&
                !/^(已完成|completed|done|已结束)$/i.test(String(parsed.overall_eta_range).trim())
                  ? ` · <span title="${escapeAttr(parsed.overall_eta_range)}">${escapeHtml(formatCompactEtaRange(parsed.overall_eta_range, drawerOverallEtaIso, nowMs))}</span>`
                  : '';
              if (drawerOverallEtaIso) {
                const overallCd = formatCountdown(drawerOverallEtaIso, nowMs);
                const cdDisplay = overallCd.isOverdue ? overallCd.text : `${etaPrefixDrawer}${overallCd.text}`;
                return `${escapeHtml(formatExactClock(drawerOverallEtaIso, nowMs))} (<span data-countdown-iso="${escapeAttr(drawerOverallEtaIso)}" data-countdown-prefix="${escapeAttr(etaPrefixDrawer)}">${escapeHtml(cdDisplay)}</span>)${rangeClean}`;
              }
              if (rangeClean) {
                return `<span title="${escapeAttr(parsed.overall_eta_range)}">${escapeHtml(formatCompactEtaRange(parsed.overall_eta_range, null, nowMs))}</span>`;
              }
              return '--';
            })()}
          </span>
          <span class="kv-k">${escapeHtml(t('drawer.currentProgress'))}</span>
          <span class="kv-v mono tabular-nums">
            ${
              parsed?.metrics?.current_step !== null && parsed?.metrics?.current_step !== undefined
                ? `${escapeHtml(parsed.metrics.current_step)}/${escapeHtml(parsed.metrics.total_steps ?? '?')} ${escapeHtml(parsed.metrics.unit || '')}`
                : getEffectiveOverallPct(parsed) !== null
                  ? `${getEffectiveOverallPct(parsed)}%`
                  : '--'
            }
            ${parsed?.metrics?.speed ? ` · ${escapeHtml(parsed.metrics.speed)}` : ''}
          </span>
          <span class="kv-k">${escapeHtml(t('drawer.keyMetric'))}</span>
          <span class="kv-v mono">${escapeHtml(parsed?.metrics?.key_metric || '--')}</span>
          <span class="kv-k">${escapeHtml(t('drawer.autoSup'))}</span>
          <span class="kv-v">${escapeHtml(parsed?.auto_supervision?.description || (paneTel?.badges || []).join(' · ') || t('common.none'))}</span>
          <span class="kv-k">${escapeHtml(t('drawer.confidence'))}</span>
          <span class="kv-v">${escapeHtml(parsed?.confidence || '--')}</span>
          <span class="kv-k">${escapeHtml(t('drawer.summary'))}</span>
          <span class="kv-v">${escapeHtml(parsed?.summary || '--')}</span>
          ${
            parsed?.risks_or_notes
              ? `<span class="kv-k">${escapeHtml(t('drawer.risks'))}</span><span class="kv-v" style="color:var(--warn-text)">${escapeHtml(parsed.risks_or_notes)}</span>`
              : ''
          }
        </div>
      </section>

      ${stagesHtml}
      ${gpuHtml}

      <section class="section-block">
        <h3 class="section-heading">
          <span>${escapeHtml(t('drawer.paneConfigHeading'))}</span>
        </h3>
        <div class="form-row">
          <input type="text" class="input" id="drawer-pane-label" style="flex:1;min-width:160px" value="${escapeAttr(pin.label || '')}" placeholder="${escapeAttr(t('drawer.paneLabelPlaceholder'))}">
          <select class="select" id="drawer-pane-auto" title="${escapeAttr(t('autoQuery.header'))}" aria-label="${escapeAttr(t('autoQuery.header'))}">${autoOpts}</select>
          <button type="button" class="btn btn-secondary" data-action="save-pane-meta" data-pane-key="${escapeAttr(paneKey)}">${escapeHtml(t('common.save'))}</button>
        </div>
        <div class="form-row" style="justify-content:space-between">
          <code class="mono truncate" style="font-size:11px;color:var(--text-muted);flex:1" title="${escapeAttr(attachCmd)}">${escapeHtml(attachCmd)}</code>
          <button type="button" class="btn btn-ghost btn-sm" data-action="copy-text" data-text="${escapeAttr(attachCmd)}">${escapeHtml(t('drawer.copyCmd'))}</button>
        </div>
      </section>

      <section class="section-block">
        <h3 class="section-heading">
          <span>${escapeHtml(t('drawer.tmuxPreviewHeading'))}</span>
          ${paneTel?.conversationId ? `<span class="mono field-hint">conv: ${escapeHtml(paneTel.conversationId.slice(0, 8))}</span>` : ''}
        </h3>
        <pre class="code-preview">${escapeHtml(previewText)}</pre>
      </section>

      ${(() => {
        const traceList =
          isQuerying && Array.isArray(qState?.trace) && qState.trace.length > 0
            ? qState.trace
            : Array.isArray(envelope?.meta?.trace)
              ? envelope.meta.trace
              : [];
        if (traceList.length === 0) return '';
        const traceAccId = `${paneKey}::trace`;
        const traceOpen = Boolean(openAccordions && openAccordions.has(traceAccId));
        return `
          <section class="section-block">
            <div class="ui-accordion ${traceOpen ? 'is-open' : ''}" data-accordion-id="${escapeAttr(traceAccId)}">
              <button type="button"
                      class="ui-accordion-head"
                      data-action="toggle-accordion"
                      data-accordion-id="${escapeAttr(traceAccId)}"
                      aria-expanded="${traceOpen ? 'true' : 'false'}">
                <span class="ui-accordion-head-left">
                  <span class="ui-accordion-icon">${TRACE_ICON_SVG}</span>
                  <span class="ui-accordion-title">${escapeHtml(t('drawer.traceHeading'))}</span>
                </span>
                <span class="ui-accordion-head-right">
                  <span class="pill pill-shadow tabular-nums">${escapeHtml(t('drawer.traceSteps', { n: traceList.length }))}</span>
                  ${CHEVRON_DOWN_SVG}
                </span>
              </button>
              <div class="ui-accordion-body">
                <div class="ui-accordion-inner">
                  <div class="ui-accordion-content">
                    ${renderTraceTimeline(traceList)}
                  </div>
                </div>
              </div>
            </div>
          </section>
        `;
      })()}

      ${(() => {
        const rawAccId = `${paneKey}::raw`;
        const rawOpen = Boolean(openAccordions && openAccordions.has(rawAccId));
        const rawBadgeText = envelope
          ? Number.isFinite(envelope.durationMs)
            ? `${(envelope.durationMs / 1000).toFixed(1)}s`
            : envelope.mode === 'live'
              ? t('common.liveRecord')
              : t('common.recorded')
          : t('common.noData');
        const rawPayload = envelope?.rawText || (parsed ? JSON.stringify(parsed, null, 2) : t('drawer.rawNotQueried'));
        return `
          <section class="section-block">
            <div class="ui-accordion ${rawOpen ? 'is-open' : ''}" data-accordion-id="${escapeAttr(rawAccId)}">
              <button type="button"
                      class="ui-accordion-head"
                      data-action="toggle-accordion"
                      data-accordion-id="${escapeAttr(rawAccId)}"
                      aria-expanded="${rawOpen ? 'true' : 'false'}">
                <span class="ui-accordion-head-left">
                  <span class="ui-accordion-icon">${CODE_ICON_SVG}</span>
                  <span class="ui-accordion-title">${escapeHtml(t('drawer.rawHeading'))}</span>
                </span>
                <span class="ui-accordion-head-right">
                  <span class="pill pill-neutral tabular-nums">${escapeHtml(rawBadgeText)}</span>
                  ${CHEVRON_DOWN_SVG}
                </span>
              </button>
              <div class="ui-accordion-body">
                <div class="ui-accordion-inner">
                  <div class="ui-accordion-content">
                    <div class="raw-json-toolbar">
                      <span class="field-hint mono truncate" title="${escapeAttr(drawerMetaTip || '')}">${escapeHtml(drawerMetaTip || t('drawer.rawDiagFallback'))}</span>
                      <button type="button" class="btn btn-secondary btn-sm" data-action="copy-text" data-text="${escapeAttr(rawPayload)}">${escapeHtml(t('drawer.copyJson'))}</button>
                    </div>
                    ${envelope?.error ? `<div class="field-hint" style="color:var(--danger-text);margin-bottom:6px">${escapeHtml(t('drawer.errorPrefix', { error: localizeBackendMessage(envelope.error) }))}</div>` : ''}
                    <pre class="code-preview">${escapeHtml(rawPayload)}</pre>
                  </div>
                </div>
              </div>
            </div>
          </section>
        `;
      })()}
    </div>
  `;
}

// ============================================================================
// Servers & Pane Discovery Modal
// ============================================================================

export function renderServersModal(state, modalState) {
  const servers = state?.config?.servers || [];
  const configuredHosts = new Set(servers.map((s) => s.host));
  const sshHosts = Array.isArray(state?.sshConfigHosts) ? state.sshConfigHosts : [];
  const pinnedList = state?.config?.pinnedPanes || [];
  const pinnedMap = new Map(pinnedList.map((p) => [p.paneKey, p]));
  const scopedCountByBase = new Map();
  for (const p of pinnedList) {
    if (p.taskId) {
      const baseKey = `${p.host}::${p.target}`;
      scopedCountByBase.set(baseKey, (scopedCountByBase.get(baseKey) || 0) + 1);
    }
  }

  const selectedHost = modalState.selectedHost || 'ALL';
  const onlyAi = modalState.onlyAi !== false;
  const search = (modalState.search || '').trim().toLowerCase();

  // Gather panes across selected host(s)
  const discovered = [];
  const targetHosts = selectedHost === 'ALL' ? servers.map((s) => s.host) : [selectedHost];
  for (const h of targetHosts) {
    const tel = state?.telemetry?.[h];
    if (!tel || !Array.isArray(tel.panes)) continue;
    for (const p of tel.panes) {
      if (onlyAi && !p.isAi) continue;
      if (search) {
        const hay = `${h} ${p.target} ${p.agentType} ${p.cwd || ''} ${p.title || ''} ${(p.badges || []).join(' ')}`.toLowerCase();
        if (!hay.includes(search)) continue;
      }
      const scopedCount = scopedCountByBase.get(p.paneKey) || 0;
      discovered.push({
        host: h,
        pane: p,
        pinned: pinnedMap.has(p.paneKey),
        scopedCount,
      });
    }
  }

  // Sort pinned (or scoped) first, then AI panes, then host/target
  discovered.sort((a, b) => {
    const aTracked = a.pinned || a.scopedCount > 0;
    const bTracked = b.pinned || b.scopedCount > 0;
    if (aTracked !== bTracked) return aTracked ? -1 : 1;
    if (a.pane.isAi !== b.pane.isAi) return a.pane.isAi ? -1 : 1;
    return `${a.host}:${a.pane.target}`.localeCompare(`${b.host}:${b.pane.target}`);
  });

  const sshOptsHtml = [
    `<option value="">${escapeHtml(t('serversModal.sshSelectPlaceholder'))}</option>`,
    ...sshHosts.map(
      (h) =>
        `<option value="${escapeAttr(h)}">${escapeHtml(h)}${configuredHosts.has(h) ? escapeHtml(t('serversModal.addedSuffix')) : ''}</option>`
    ),
  ].join('');

  const serverTabsHtml = [
    `<button type="button" class="server-tab ${selectedHost === 'ALL' ? 'is-active' : ''}" data-action="modal-select-host" data-host="ALL">${escapeHtml(t('serversModal.allHosts', { n: servers.length }))}</button>`,
    ...servers.map((s) => {
      const tel = state?.telemetry?.[s.host];
      const dot = tel?.reachable ? 'dot-ok' : tel?.reachable === false ? 'dot-danger' : 'dot-muted';
      const paneCount = Array.isArray(tel?.panes) ? tel.panes.length : 0;
      return `
        <button type="button" class="server-tab ${selectedHost === s.host ? 'is-active' : ''}" data-action="modal-select-host" data-host="${escapeAttr(s.host)}">
          <span class="status-dot ${dot}"></span>
          <span class="mono">${escapeHtml(s.host)}</span>
          <span class="field-hint tabular-nums">(${paneCount})</span>
        </button>
      `;
    }),
  ].join('');

  const selectedServerObj = selectedHost !== 'ALL' ? servers.find((s) => s.host === selectedHost) : null;

  return `
    <div class="modal-header">
      <h2 class="modal-title" id="servers-modal-title">${escapeHtml(t('serversModal.title'))}</h2>
      <button type="button" class="btn btn-icon-ghost" data-action="close-modals" aria-label="${escapeAttr(t('common.close'))}">${CLOSE_SVG}</button>
    </div>

    <div class="modal-body">
      <div class="section-block">
        <div class="field-label">${escapeHtml(t('serversModal.addHeading'))}</div>
        <div class="form-row">
          <select class="select" id="add-host-ssh-select" style="min-width:190px">
            ${sshOptsHtml}
          </select>
          <input type="text" class="input mono" id="add-host-input" style="flex:1;min-width:140px" placeholder="${escapeAttr(t('serversModal.hostInputPlaceholder'))}">
          <input type="text" class="input" id="add-host-label" style="width:150px" placeholder="${escapeAttr(t('serversModal.labelInputPlaceholder'))}">
          <button type="button" class="btn btn-primary" data-action="add-server">${escapeHtml(t('serversModal.addBtn'))}</button>
        </div>
      </div>

      <div class="server-tabs">${serverTabsHtml}</div>

      <div class="form-row" style="justify-content:space-between">
        <div class="form-row">
          <div class="segmented" role="group" aria-label="${escapeAttr(t('serversModal.filterAria'))}">
            <button type="button" class="seg-btn ${onlyAi ? 'is-active' : ''}" data-action="modal-filter-ai" data-only-ai="1">${escapeHtml(t('serversModal.onlyAi'))}</button>
            <button type="button" class="seg-btn ${!onlyAi ? 'is-active' : ''}" data-action="modal-filter-ai" data-only-ai="0">${escapeHtml(t('serversModal.allPanes'))}</button>
          </div>
          <input type="search" class="input" id="modal-pane-search" style="width:220px" value="${escapeAttr(modalState.search || '')}" placeholder="${escapeAttr(t('serversModal.searchPlaceholder'))}">
        </div>
        <div class="form-row">
          <button type="button" class="btn btn-secondary btn-sm" data-action="refresh-host" data-host="${escapeAttr(selectedHost === 'ALL' ? '' : selectedHost)}">${escapeHtml(t('serversModal.rescan'))}</button>
          ${
            selectedServerObj
              ? `<button type="button" class="btn btn-danger-tint btn-sm" data-action="remove-server" data-host="${escapeAttr(selectedServerObj.host)}">${escapeHtml(t('serversModal.removeHost', { host: selectedServerObj.host }))}</button>`
              : ''
          }
        </div>
      </div>

      ${
        discovered.length === 0
          ? `<div class="gantt-empty">${escapeHtml(t('serversModal.empty', { hint: onlyAi ? t('serversModal.emptyOnlyAiHint') : '' }))}</div>`
          : `<table class="data-table">
              <thead>
                <tr>
                  <th>${escapeHtml(t('serversModal.colPane'))}</th>
                  <th>${escapeHtml(t('serversModal.colType'))}</th>
                  <th>${escapeHtml(t('serversModal.colPreview'))}</th>
                  <th style="width:104px;text-align:right">${escapeHtml(t('serversModal.colAction'))}</th>
                </tr>
              </thead>
              <tbody>
                ${discovered
                  .map(({ host, pane, pinned, scopedCount }) => {
                    const preview = (pane.previewLines || []).slice(-3).join('\n');
                    return `
                      <tr>
                        <td style="max-width:240px">
                          <div class="form-row" style="gap:5px">
                            <span class="host-tag">${escapeHtml(host)}</span>
                            <span class="mono" style="color:var(--text-primary);font-weight:500">${escapeHtml(pane.target)}</span>
                            ${scopedCount > 0 ? `<span class="pill pill-info" title="${escapeAttr(t('serversModal.scopedTitle', { n: scopedCount }))}">${escapeHtml(t('serversModal.scopedBadge', { n: scopedCount }))}</span>` : ''}
                          </div>
                          <div class="field-hint mono truncate" style="margin-top:3px" title="${escapeAttr(pane.cwd || '')}">${escapeHtml(pane.cwd || pane.currentCommand || '-')}</div>
                        </td>
                        <td>
                          <div class="form-row" style="gap:4px">
                            <span class="agent-badge">${escapeHtml(pane.agentType || 'shell')}</span>
                            ${pane.agentBusy ? `<span class="pill pill-info">${escapeHtml(t('common.busy'))}</span>` : ''}
                            ${pane.conversationId ? `<span class="pill pill-ok" title="${escapeAttr(t('serversModal.transcriptTitle'))}">transcript</span>` : ''}
                          </div>
                          ${
                            (pane.badges || []).length > 0
                              ? `<div class="field-hint truncate" style="max-width:170px;margin-top:3px" title="${escapeAttr(pane.badges.join(' · '))}">${escapeHtml(pane.badges.join(' · '))}</div>`
                              : ''
                          }
                        </td>
                        <td style="max-width:260px">
                          <pre class="pane-preview-snippet" title="${escapeAttr(preview)}">${escapeHtml(preview || '-')}</pre>
                        </td>
                        <td style="text-align:right">
                          ${
                            pinned
                              ? `<button type="button" class="btn btn-secondary btn-sm" data-action="unpin-pane" data-pane-key="${escapeAttr(pane.paneKey)}">${escapeHtml(t('serversModal.unpinBtn'))}</button>`
                              : `<button type="button" class="btn btn-accent-tint btn-sm" data-action="pin-pane" data-host="${escapeAttr(host)}" data-target="${escapeAttr(pane.target)}" data-label="${escapeAttr(pane.title || pane.target)}">${escapeHtml(t('serversModal.pinBtn'))}</button>`
                          }
                        </td>
                      </tr>
                    `;
                  })
                  .join('')}
              </tbody>
            </table>`
      }
    </div>

    <div class="modal-footer">
      <span class="field-hint">${escapeHtml(t('serversModal.footerStats', { discovered: discovered.length, pinned: (state?.config?.pinnedPanes || []).length }))}</span>
      <button type="button" class="btn btn-secondary" data-action="close-modals">${escapeHtml(t('common.done'))}</button>
    </div>
  `;
}

// ============================================================================
// Prompt Template & Alert Settings Modal
// ============================================================================

export function renderSettingsModal(state, { notifyPermission = 'default', notifyEnabled = false } = {}) {
  const cfg = state?.config || {};
  const permText =
    notifyPermission === 'granted'
      ? notifyEnabled
        ? t('settingsModal.permGrantedOn')
        : t('settingsModal.permGrantedOff')
      : notifyPermission === 'denied'
        ? t('settingsModal.permDenied')
        : t('settingsModal.permDefault');

  return `
    <div class="modal-header">
      <h2 class="modal-title" id="settings-modal-title">${escapeHtml(t('settingsModal.title'))}</h2>
      <button type="button" class="btn btn-icon-ghost" data-action="close-modals" aria-label="${escapeAttr(t('common.close'))}">${CLOSE_SVG}</button>
    </div>

    <div class="modal-body">
      <div class="form-grid-2">
        <label class="field">
          <span class="field-label">${escapeHtml(t('settingsModal.pollInterval'))}</span>
          <input type="number" class="input mono tabular-nums" id="set-poll-interval" min="5" max="300" step="1" value="${escapeAttr(cfg.pollIntervalSec ?? 15)}">
          <span class="field-hint">${escapeHtml(t('settingsModal.pollIntervalHint'))}</span>
        </label>
        <label class="field">
          <span class="field-label">${escapeHtml(t('settingsModal.alertLead'))}</span>
          <input type="number" class="input mono tabular-nums" id="set-alert-lead" min="5" max="720" step="5" value="${escapeAttr(cfg.alertLeadMinutes ?? 60)}">
          <span class="field-hint">${escapeHtml(t('settingsModal.alertLeadHint'))}</span>
        </label>
      </div>

      <div class="field">
        <span class="field-label">${escapeHtml(t('settingsModal.desktopNotify'))}</span>
        <div class="form-row" style="justify-content:space-between;padding:8px 10px;background:var(--bg-inset);border:1px solid var(--border-subtle);border-radius:var(--radius-sm)">
          <span class="field-hint">${escapeHtml(t('settingsModal.currentStatus'))}<strong style="color:var(--text-primary)">${escapeHtml(permText)}</strong></span>
          <div class="form-row">
            <button type="button" class="btn btn-secondary btn-sm" data-action="toggle-notify">${escapeHtml(notifyEnabled ? t('settingsModal.disableNotify') : t('settingsModal.enableNotify'))}</button>
            <button type="button" class="btn btn-ghost btn-sm" data-action="test-notify">${escapeHtml(t('settingsModal.testNotify'))}</button>
          </div>
        </div>
      </div>

      <div class="field">
        <div class="form-row" style="justify-content:space-between">
          <span class="field-label">${escapeHtml(t('settingsModal.promptTemplate'))}</span>
          <div class="placeholder-chips">
            <span class="field-hint">${escapeHtml(t('settingsModal.insertVar'))}</span>
            <button type="button" class="chip-btn" data-action="insert-placeholder" data-token="{{CURRENT_TIME_ISO}}">{{CURRENT_TIME_ISO}}</button>
            <button type="button" class="chip-btn" data-action="insert-placeholder" data-token="{{HOST}}">{{HOST}}</button>
            <button type="button" class="chip-btn" data-action="insert-placeholder" data-token="{{TARGET}}">{{TARGET}}</button>
          </div>
        </div>
        <textarea class="textarea mono" id="set-prompt-template" rows="12" spellcheck="false">${escapeHtml(cfg.promptTemplate || cfg.defaultPromptTemplate || '')}</textarea>
        <span class="field-hint">${escapeHtml(t('settingsModal.promptHint'))}</span>
      </div>
    </div>

    <div class="modal-footer">
      <button type="button" class="btn btn-ghost" data-action="reset-prompt">${escapeHtml(t('settingsModal.resetPrompt'))}</button>
      <div class="form-row">
        <button type="button" class="btn btn-secondary" data-action="close-modals">${escapeHtml(t('common.cancel'))}</button>
        <button type="button" class="btn btn-primary" data-action="save-settings">${escapeHtml(t('settingsModal.save'))}</button>
      </div>
    </div>
  `;
}
