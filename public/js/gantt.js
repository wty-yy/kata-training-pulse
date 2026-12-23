import {
  escapeHtml,
  escapeAttr,
  getReportParsed,
  parseIsoMs,
  formatClockHms,
  formatClockHm,
  formatExactClock,
  formatCountdown,
  formatDurationShort,
  formatGiB,
} from './api.js';
import { t } from './i18n.js';

const CUDA_CHIP_SVG =
  '<svg class="cuda-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.2"/><path d="M6.5 2v2M9.5 2v2M6.5 12v2M9.5 12v2M2 6.5h2M2 9.5h2M12 6.5h2M12 9.5h2"/></svg>';

const GANTT_GRIP_SVG =
  '<svg class="gantt-grip-icon" viewBox="0 0 10 14" fill="currentColor" aria-hidden="true"><circle cx="3" cy="3" r="1"/><circle cx="7" cy="3" r="1"/><circle cx="3" cy="7" r="1"/><circle cx="7" cy="7" r="1"/><circle cx="3" cy="11" r="1"/><circle cx="7" cy="11" r="1"/></svg>';

const DONE_CHECK_SVG =
  '<svg class="gantt-done-check" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.25 6.25L4.75 8.75L9.75 3.5"/></svg>';

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MIN_SEG_MS = 0.25 * HOUR_MS;

// Viewport-independent pixels-per-hour per zoom preset (#184) so collapsing/expanding
// sidebars or resizing desktop windows never rescales bars or causes a post-transition jump.
function getPxPerHourForZoom(zoomHours) {
  if (zoomHours <= 12) return 88;
  if (zoomHours <= 24) return 46;
  if (zoomHours <= 48) return 26;
  return 10;
}

function getStageStatusLabel(status) {
  const keyMap = {
    done: 'stage.done',
    running: 'stage.running',
    pending: 'stage.pending',
    blocked: 'stage.blocked',
    failed: 'stage.failedLong',
    skipped: 'stage.skipped',
  };
  return keyMap[status] ? t(keyMap[status]) : String(status || '');
}

const TASK_DOT_CLASS = {
  running: 'dot-ok',
  waiting_human: 'dot-warn',
  queued: 'dot-info',
  completed: 'dot-ok',
  paused: 'dot-muted',
  failed: 'dot-danger',
  idle: 'dot-muted',
};

function clampMs(ms, minMs, maxMs) {
  return Math.max(minMs, Math.min(maxMs, ms));
}

function isReasonableTs(ms, nowMs) {
  if (!Number.isFinite(ms)) return false;
  return ms > nowMs - 30 * DAY_MS && ms < nowMs + 60 * DAY_MS;
}

export function getPaneSortedCudaIndices(pane, reports = {}) {
  const paneKey = typeof pane === 'string' ? pane : pane?.paneKey;
  const parsed = paneKey ? getReportParsed(reports?.[paneKey]) : null;
  const raw = Array.isArray(parsed?.gpu_indices) ? parsed.gpu_indices : [];
  const nums = Array.from(
    new Set(
      raw
        .map((v) => Number(v))
        .filter((n) => Number.isFinite(n) && Number.isInteger(n) && n >= 0)
    )
  ).sort((x, y) => x - y);
  return nums.length > 0 ? nums : [Infinity];
}

export function comparePanesByCudaAsc(a, b, reports = {}, fallbackIndexMap = null) {
  const aIds = getPaneSortedCudaIndices(a, reports);
  const bIds = getPaneSortedCudaIndices(b, reports);
  const len = Math.max(aIds.length, bIds.length);
  for (let i = 0; i < len; i++) {
    const av = i < aIds.length ? aIds[i] : -1;
    const bv = i < bIds.length ? bIds[i] : -1;
    if (av !== bv) return av - bv;
  }
  const aKey = typeof a === 'string' ? a : a?.paneKey || '';
  const bKey = typeof b === 'string' ? b : b?.paneKey || '';
  if (fallbackIndexMap instanceof Map) {
    const ai = fallbackIndexMap.has(aKey) ? fallbackIndexMap.get(aKey) : Number.MAX_SAFE_INTEGER;
    const bi = fallbackIndexMap.has(bKey) ? fallbackIndexMap.get(bKey) : Number.MAX_SAFE_INTEGER;
    if (ai !== bi) return ai - bi;
  }
  const aTarget = String((typeof a === 'object' ? a?.target : '') || aKey);
  const bTarget = String((typeof b === 'object' ? b?.target : '') || bKey);
  return aTarget.localeCompare(bTarget);
}

export function computeStageSegments(parsed, nowMs) {
  if (!parsed) return [];
  const rawStages = Array.isArray(parsed.stages) ? parsed.stages : [];
  const overallEtaMs = parseIsoMs(parsed.overall_eta_iso);
  const reportedAtMs = parseIsoMs(parsed.reported_at);

  if (rawStages.length === 0) {
    const status =
      parsed.status === 'completed'
        ? 'done'
        : parsed.status === 'failed'
          ? 'failed'
          : parsed.status === 'waiting_human'
            ? 'blocked'
            : parsed.status === 'queued'
              ? 'pending'
              : 'running';
    const pct = Number.isFinite(parsed.overall_progress_pct) ? parsed.overall_progress_pct : null;
    let endMs = isReasonableTs(overallEtaMs, nowMs) ? overallEtaMs : nowMs + 3 * HOUR_MS;
    let startMs = nowMs - 1.5 * HOUR_MS;
    if (status === 'done') {
      endMs = isReasonableTs(overallEtaMs, nowMs)
        ? overallEtaMs
        : isReasonableTs(reportedAtMs, nowMs)
          ? reportedAtMs
          : nowMs;
      startMs = endMs - 2 * HOUR_MS;
    } else if (status === 'pending') {
      startMs = nowMs;
      endMs =
        isReasonableTs(overallEtaMs, nowMs) && overallEtaMs > startMs + MIN_SEG_MS
          ? overallEtaMs
          : startMs + 3 * HOUR_MS;
    } else if (pct !== null && pct > 3 && pct < 98 && endMs > nowMs) {
      const elapsed = ((endMs - nowMs) * pct) / (100 - pct);
      startMs = nowMs - clampMs(elapsed, 0.4 * HOUR_MS, 48 * HOUR_MS);
    }
    return [
      {
        stage: {
          id: 'overall',
          name: parsed.task_name || t('stage.defaultName'),
          status,
          progress_pct: pct,
          eta_iso: parsed.overall_eta_iso || null,
          note: parsed.summary || '',
          needs_human_after: Boolean(parsed.human_intervention?.needed),
        },
        index: 0,
        startMs,
        endMs: Math.max(endMs, startMs + 0.35 * HOUR_MS),
        pct,
        status,
      },
    ];
  }

  const n = rawStages.length;
  const out = new Array(n);

  // Locate primary anchor (first running/blocked/failed stage)
  let anchorIdx = rawStages.findIndex((s) =>
    ['running', 'blocked', 'failed'].includes(s?.status)
  );
  const allDone = rawStages.every((s) => s?.status === 'done' || s?.status === 'skipped');
  const allPending = rawStages.every((s) => s?.status === 'pending');

  if (anchorIdx === -1) {
    if (allDone) {
      // Prefer the last actually 'done' stage when trailing stages are 'skipped'
      let lastDoneIdx = -1;
      for (let i = n - 1; i >= 0; i--) {
        if (rawStages[i]?.status === 'done') {
          lastDoneIdx = i;
          break;
        }
      }
      anchorIdx = lastDoneIdx >= 0 ? lastDoneIdx : n - 1;
    } else if (allPending) {
      anchorIdx = 0;
    } else {
      const firstNotDone = rawStages.findIndex(
        (s) => s?.status !== 'done' && s?.status !== 'skipped'
      );
      // Legacy/stale snapshot with top-level status === 'completed' and a trailing pending stage:
      // anchor from the last completed stage before it so walking forward places the trailing
      // pending stage sequentially after prevSeg.endMs instead of dragging it to nowMs.
      let lastDoneBefore = -1;
      if (parsed.status === 'completed' && firstNotDone > 0) {
        for (let i = firstNotDone - 1; i >= 0; i--) {
          if (rawStages[i]?.status === 'done') {
            lastDoneBefore = i;
            break;
          }
        }
      }
      if (lastDoneBefore >= 0) {
        anchorIdx = lastDoneBefore;
      } else {
        anchorIdx = firstNotDone >= 0 ? firstNotDone : n - 1;
      }
    }
  }

  // Compute anchor segment
  const anchor = rawStages[anchorIdx] || {};
  const anchorStatus = anchor.status || 'running';
  const anchorStartRaw = parseIsoMs(anchor.start_iso);
  const anchorEtaRaw = parseIsoMs(anchor.eta_iso);
  const anchorDurMs =
    Number.isFinite(anchor.duration_hours) && anchor.duration_hours > 0
      ? anchor.duration_hours * HOUR_MS
      : null;
  const anchorPct = Number.isFinite(anchor.progress_pct)
    ? Math.max(0, Math.min(100, anchor.progress_pct))
    : null;

  let aStart = isReasonableTs(anchorStartRaw, nowMs) ? anchorStartRaw : null;
  let aEnd = isReasonableTs(anchorEtaRaw, nowMs) ? anchorEtaRaw : null;

  if (anchorStatus === 'done' || anchorStatus === 'skipped') {
    if (!aEnd && anchorIdx === n - 1 && isReasonableTs(overallEtaMs, nowMs)) {
      aEnd = overallEtaMs;
    }
    if (!aEnd) {
      aEnd = isReasonableTs(reportedAtMs, nowMs) ? reportedAtMs : nowMs;
    }
    if (!aStart) {
      aStart = aEnd - Math.max(MIN_SEG_MS, anchorDurMs || 2 * HOUR_MS);
    }
    if (aEnd < aStart + MIN_SEG_MS) {
      if (isReasonableTs(anchorEtaRaw, nowMs)) {
        // Preserve the completed stage's real end timestamp rather than pushing it past NOW
        aStart = aEnd - Math.max(MIN_SEG_MS, anchorDurMs || 0.5 * HOUR_MS);
      } else {
        aEnd = aStart + Math.max(MIN_SEG_MS, anchorDurMs || 0.5 * HOUR_MS);
      }
    }
  } else if (anchorStatus === 'pending') {
    // Look up preceding stage's eta_iso (if any) so pending anchor doesn't overlap earlier work
    let prevEtaMs = null;
    for (let i = anchorIdx - 1; i >= 0; i--) {
      const pEta = parseIsoMs(rawStages[i]?.eta_iso);
      if (isReasonableTs(pEta, nowMs)) {
        prevEtaMs = pEta;
        break;
      }
    }

    // Determine aStart BEFORE falling back aEnd to overallEtaMs so a past overallEtaMs
    // can never produce aStart > aEnd or negative width.
    if (!aStart) {
      if (parsed.status === 'completed') {
        aStart =
          prevEtaMs !== null
            ? prevEtaMs
            : isReasonableTs(reportedAtMs, nowMs)
              ? reportedAtMs
              : nowMs;
      } else {
        aStart = prevEtaMs !== null ? Math.max(nowMs, prevEtaMs) : nowMs;
      }
    }

    if (!(aEnd !== null && aEnd > aStart + MIN_SEG_MS)) {
      if (
        anchorIdx === n - 1 &&
        isReasonableTs(overallEtaMs, nowMs) &&
        overallEtaMs > aStart + MIN_SEG_MS
      ) {
        aEnd = overallEtaMs;
      } else if (
        isReasonableTs(anchorStartRaw, nowMs) &&
        isReasonableTs(anchorEtaRaw, nowMs) &&
        anchorEtaRaw > anchorStartRaw
      ) {
        // Explicit short positive pending window (e.g. a 7-min scheduled eval)
        aEnd = aStart + Math.max(MIN_SEG_MS, anchorDurMs || MIN_SEG_MS);
      } else {
        aEnd = aStart + Math.max(MIN_SEG_MS, anchorDurMs || 3 * HOUR_MS);
      }
    }
  } else {
    // running / blocked / failed
    if (
      !aEnd &&
      anchorIdx === n - 1 &&
      isReasonableTs(overallEtaMs, nowMs) &&
      (aStart === null || overallEtaMs > aStart + MIN_SEG_MS)
    ) {
      aEnd = overallEtaMs;
    }
    if (!aEnd) {
      if (aStart && anchorDurMs) aEnd = aStart + anchorDurMs;
      else if (anchorDurMs && anchorPct !== null && anchorPct < 99) {
        aEnd = nowMs + anchorDurMs * Math.max(0.05, 1 - anchorPct / 100);
      } else {
        aEnd = nowMs + (anchorDurMs || 3 * HOUR_MS);
      }
    }
    if (!aStart) {
      if (anchorDurMs) {
        aStart = aEnd - anchorDurMs;
      } else if (anchorPct !== null && anchorPct > 3 && anchorPct < 98 && aEnd > nowMs) {
        const inferredElapsed = ((aEnd - nowMs) * anchorPct) / (100 - anchorPct);
        aStart = nowMs - clampMs(inferredElapsed, 0.4 * HOUR_MS, 48 * HOUR_MS);
      } else {
        aStart = Math.min(nowMs - 1.2 * HOUR_MS, aEnd - 0.8 * HOUR_MS);
      }
    }
    if (aEnd < aStart + MIN_SEG_MS) {
      aEnd = aStart + Math.max(0.5 * HOUR_MS, anchorDurMs || 1 * HOUR_MS);
    }
  }

  out[anchorIdx] = {
    stage: anchor,
    index: anchorIdx,
    startMs: aStart,
    endMs: aEnd,
    pct: anchorPct,
    status: anchorStatus,
  };

  // Walk backwards before anchor (usually done stages)
  for (let i = anchorIdx - 1; i >= 0; i--) {
    const st = rawStages[i] || {};
    const nextSeg = out[i + 1];
    const durMs =
      Number.isFinite(st.duration_hours) && st.duration_hours > 0
        ? Math.max(MIN_SEG_MS, st.duration_hours * HOUR_MS)
        : 1.8 * HOUR_MS;
    const rawStart = parseIsoMs(st.start_iso);
    const rawEnd = parseIsoMs(st.eta_iso);
    let endMs = isReasonableTs(rawEnd, nowMs) ? rawEnd : nextSeg.startMs;
    let startMs = isReasonableTs(rawStart, nowMs) ? rawStart : endMs - durMs;
    if (endMs > nextSeg.startMs) {
      endMs = nextSeg.startMs;
    }
    if (startMs > endMs - MIN_SEG_MS) {
      startMs = endMs - Math.max(0.5 * HOUR_MS, durMs);
    }
    out[i] = {
      stage: st,
      index: i,
      startMs,
      endMs,
      pct: st.status === 'done' ? 100 : Number.isFinite(st.progress_pct) ? st.progress_pct : null,
      status: st.status || 'done',
    };
  }

  // Walk forwards after anchor (usually pending stages)
  for (let i = anchorIdx + 1; i < n; i++) {
    const st = rawStages[i] || {};
    const prevSeg = out[i - 1];
    const rawDurMs =
      Number.isFinite(st.duration_hours) && st.duration_hours > 0
        ? st.duration_hours * HOUR_MS
        : null;
    const durMs = rawDurMs !== null ? Math.max(MIN_SEG_MS, rawDurMs) : 2.5 * HOUR_MS;
    const rawStart = parseIsoMs(st.start_iso);
    const rawEnd = parseIsoMs(st.eta_iso);

    let startMs =
      isReasonableTs(rawStart, nowMs) && rawStart >= prevSeg.endMs - 0.1 * HOUR_MS
        ? rawStart
        : prevSeg.endMs;
    let endMs =
      isReasonableTs(rawEnd, nowMs) && rawEnd > startMs + MIN_SEG_MS
        ? rawEnd
        : null;

    if (
      !endMs &&
      i === n - 1 &&
      isReasonableTs(overallEtaMs, nowMs) &&
      overallEtaMs > startMs + MIN_SEG_MS
    ) {
      endMs = overallEtaMs;
    }
    if (!endMs) {
      if (isReasonableTs(rawStart, nowMs) && isReasonableTs(rawEnd, nowMs) && rawEnd > rawStart) {
        endMs = startMs + Math.max(MIN_SEG_MS, rawDurMs || MIN_SEG_MS);
      } else {
        endMs = startMs + durMs;
      }
    }
    out[i] = {
      stage: st,
      index: i,
      startMs,
      endMs,
      pct: st.status === 'done' ? 100 : Number.isFinite(st.progress_pct) ? st.progress_pct : 0,
      status: st.status || 'pending',
    };
  }

  // Hard invariant: every segment has finite timestamps and duration >= MIN_SEG_MS (0.25h)
  for (let i = 0; i < out.length; i++) {
    const seg = out[i];
    if (!Number.isFinite(seg.startMs)) {
      seg.startMs = i > 0 ? out[i - 1].endMs : nowMs;
    }
    if (!Number.isFinite(seg.endMs) || seg.endMs < seg.startMs + MIN_SEG_MS) {
      seg.endMs = seg.startMs + MIN_SEG_MS;
    }
  }

  return out;
}

export function resolveRowCompletion(parsed, segments, nowMs = Date.now()) {
  if (!parsed || !Array.isArray(segments) || segments.length === 0) {
    return { allStagesDone: false, isRowCompleted: false, completedAtMs: null };
  }
  const allStagesDone = segments.every((s) => s.status === 'done' || s.status === 'skipped');
  const isRowCompleted =
    allStagesDone && parsed.status !== 'running' && parsed.status !== 'failed';

  let completedAtMs = null;
  if (isRowCompleted) {
    let lastDoneSeg = null;
    for (let i = segments.length - 1; i >= 0; i--) {
      if (segments[i]?.status === 'done') {
        lastDoneSeg = segments[i];
        break;
      }
    }
    const candidates = [
      lastDoneSeg ? parseIsoMs(lastDoneSeg.stage?.eta_iso) : null,
      parseIsoMs(parsed.overall_eta_iso),
      parseIsoMs(parsed.reported_at),
    ];
    for (const ms of candidates) {
      if (isReasonableTs(ms, nowMs) && ms <= nowMs + 5 * 60 * 1000) {
        completedAtMs = ms;
        break;
      }
    }
  }

  return { allStagesDone, isRowCompleted, completedAtMs };
}

export function resolveStageTimeline(stages, report, nowMs = Date.now()) {
  if (!report && (!Array.isArray(stages) || stages.length === 0)) return [];
  const synthesized = report
    ? Array.isArray(stages)
      ? { ...report, stages }
      : report
    : { stages, status: 'running' };
  const segs = computeStageSegments(synthesized, nowMs);
  if (Array.isArray(stages) && stages.length > 0) {
    return stages.map((st, idx) => {
      const seg = segs[idx];
      return seg
        ? {
            index: idx,
            stage: st,
            status: seg.status || st?.status || 'pending',
            startMs: seg.startMs,
            endMs: seg.endMs,
            pct: seg.pct,
          }
        : {
            index: idx,
            stage: st,
            status: st?.status || 'pending',
            startMs: null,
            endMs: null,
            pct: Number.isFinite(st?.progress_pct) ? st.progress_pct : null,
          };
    });
  }
  return segs;
}

export function computeLiveStagePct(stage, windowObj, nowMs = Date.now()) {
  const status = stage?.status || windowObj?.status || 'pending';
  if (status === 'done' || status === 'skipped') return 100;
  if (
    status === 'running' &&
    windowObj &&
    Number.isFinite(windowObj.startMs) &&
    Number.isFinite(windowObj.endMs) &&
    windowObj.endMs > windowObj.startMs
  ) {
    const raw =
      ((nowMs - windowObj.startMs) / Math.max(1, windowObj.endMs - windowObj.startMs)) * 100;
    return Math.max(0, Math.min(100, raw));
  }
  if (Number.isFinite(stage?.progress_pct)) {
    return Math.max(0, Math.min(100, stage.progress_pct));
  }
  return 0;
}

export function isMarkerHandled(interventionState, targetEtaIso, reportedAtIso) {
  if (interventionState?.status !== 'handled') return false;
  const forEta = interventionState.forEtaIso ? String(interventionState.forEtaIso).trim() : '';
  const targetEta = targetEtaIso ? String(targetEtaIso).trim() : '';
  if (forEta && targetEta) {
    return forEta === targetEta;
  }
  const updatedMs = parseIsoMs(interventionState.updatedAt);
  if (updatedMs === null) return false;
  if (!reportedAtIso) return true;
  const reportedMs = parseIsoMs(reportedAtIso);
  if (reportedMs === null) return false;
  return updatedMs >= reportedMs - 5000;
}

export function computeInterventionMarkers({
  parsed,
  segments,
  interventionState,
  alertLeadMinutes,
  nowMs,
  paneMeta,
}) {
  if (!parsed) return [];
  const markers = [];
  const hi = parsed.human_intervention;
  const leadMs = (alertLeadMinutes || 60) * 60 * 1000;
  const reportedAtIso = parsed.reported_at || null;
  const safeSegments = Array.isArray(segments) ? segments : [];

  const isSnoozed =
    interventionState?.status === 'snoozed' &&
    parseIsoMs(interventionState.snoozeUntil) > nowMs;

  let primaryMarker = null;

  if (hi && hi.needed) {
    let etaMs = parseIsoMs(hi.eta_iso);
    let stageIndex = -1;
    if (hi.stage_id) {
      stageIndex = safeSegments.findIndex((s) => s.stage?.id === hi.stage_id);
      if (!isReasonableTs(etaMs, nowMs) && stageIndex >= 0) {
        etaMs = safeSegments[stageIndex].endMs;
      }
    }
    if (!isReasonableTs(etaMs, nowMs)) {
      etaMs = hi.urgency === 'now' ? nowMs : safeSegments[safeSegments.length - 1]?.endMs || nowMs;
    }

    // Match primary intervention marker to its owning stage bar if not already matched by stage_id
    if (stageIndex === -1 && safeSegments.length > 0) {
      let bestIdx = -1;
      let bestDiff = 15 * 60 * 1000 + 1;
      for (const seg of safeSegments) {
        const diff = Math.abs(seg.endMs - etaMs);
        if (diff <= 15 * 60 * 1000 && diff < bestDiff) {
          bestDiff = diff;
          bestIdx = seg.index;
        }
      }
      if (bestIdx >= 0) {
        stageIndex = bestIdx;
      } else if (
        hi.urgency !== 'now' &&
        etaMs >= safeSegments[safeSegments.length - 1].endMs - 15 * 60 * 1000
      ) {
        stageIndex = safeSegments.length - 1;
      }
    }

    const primaryHandled = isMarkerHandled(interventionState, hi.eta_iso || null, reportedAtIso);
    const isUrgent =
      !primaryHandled &&
      !isSnoozed &&
      (hi.urgency === 'now' || etaMs - nowMs <= leadMs);

    primaryMarker = {
      kind: 'primary',
      stageIndex,
      stageId: hi.stage_id || (stageIndex >= 0 ? safeSegments[stageIndex]?.stage?.id || null : null),
      etaMs,
      isUrgent,
      isHandled: primaryHandled,
      isSnoozed,
      urgency: hi.urgency || 'upcoming',
      reason: hi.reason || t('gantt.markerDefaultReason'),
      decisionOptions: Array.isArray(hi.decision_options) ? hi.decision_options : [],
      etaWindow: hi.eta_window || '',
      paneKey: paneMeta.paneKey,
      host: paneMeta.host,
      target: paneMeta.target,
      taskName: paneMeta.taskName,
    };
    markers.push(primaryMarker);
  }

  const allStagesDone =
    safeSegments.length > 0 &&
    safeSegments.every((s) => s.status === 'done' || s.status === 'skipped');

  // Also render stage-level needs_human_after markers when distinct from primary/other markers
  for (let segPos = 0; segPos < safeSegments.length; segPos++) {
    const seg = safeSegments[segPos];
    if (!seg.stage?.needs_human_after) continue;
    if (seg.status === 'skipped') continue;
    const etaMs = seg.endMs;
    const duplicate = markers.some(
      (m) =>
        m.stageIndex === seg.index ||
        (seg.stage?.id && m.stageId && m.stageId === seg.stage.id) ||
        (m.stageIndex < 0 && Math.abs(m.etaMs - etaMs) <= 15 * 60 * 1000)
    );
    if (duplicate) continue;

    const matchesHiMeta = Boolean(
      hi && hi.stage_id && seg.stage?.id && hi.stage_id === seg.stage.id
    );
    const hasStartedLaterStage = safeSegments
      .slice(segPos + 1)
      .some((later) =>
        ['running', 'done', 'failed', 'blocked'].includes(later?.status)
      );
    const stageAlreadyPassed =
      seg.status === 'done' &&
      (hasStartedLaterStage ||
        (allStagesDone && parsed.status === 'completed' && !hi?.needed));

    const stageTargetEtaIso =
      seg.stage?.eta_iso || (matchesHiMeta ? hi?.eta_iso || null : null);
    // If an earlier primary intervention exists and this is a later future stage with no explicit
    // eta_iso, don't let the earlier primary's handled state prematurely mark this future stage handled.
    const scopedToEarlierPrimary =
      Boolean(primaryMarker) &&
      primaryMarker.stageIndex >= 0 &&
      seg.index > primaryMarker.stageIndex &&
      !stageTargetEtaIso;

    const stageHandled =
      stageAlreadyPassed ||
      (!scopedToEarlierPrimary &&
        isMarkerHandled(interventionState, stageTargetEtaIso, reportedAtIso));
    const stageSnoozed = !stageHandled && isSnoozed && (!primaryMarker || matchesHiMeta);
    const isUrgent = !stageHandled && !stageSnoozed && etaMs - nowMs <= leadMs;

    markers.push({
      kind: 'stage',
      stageIndex: seg.index,
      stageId: seg.stage?.id || null,
      etaMs,
      isUrgent,
      isHandled: stageHandled,
      isSnoozed: stageSnoozed,
      urgency: isUrgent ? 'soon' : 'upcoming',
      reason:
        matchesHiMeta && hi.reason
          ? hi.reason
          : t('gantt.markerStageReason', { stage: seg.stage.name || seg.stage.id }),
      decisionOptions:
        matchesHiMeta && Array.isArray(hi.decision_options) ? hi.decision_options : [],
      etaWindow: matchesHiMeta && hi.eta_window ? hi.eta_window : '',
      paneKey: paneMeta.paneKey,
      host: paneMeta.host,
      target: paneMeta.target,
      taskName: paneMeta.taskName,
    });
  }

  return markers;
}

export class GanttTimeline {
  constructor(mountEl, tooltipEl, callbacks = {}) {
    this.mountEl = mountEl;
    this.tooltipEl = tooltipEl;
    this.callbacks = callbacks;
    this.zoomHours = 24;
    this.windowStartMs = 0;
    this.windowEndMs = 0;
    this.pxPerHour = getPxPerHourForZoom(24);
    this.canvasWidth = 0;
    this.lastRailWidth = 0;
    this.lastScrollLeft = null;
    this.lastVisibleStartMs = null;
    this.hasAutoCentered = false;
    this._pendingZoomAnim = false;
    this.highlightedPaneKey = null;
    this.queryMode = 'readonly';
    this.customOrder = false;
    this.lastOrderedPanes = [];
    this._draggedPaneKey = null;
    this._justDraggedUntil = 0;
    this.tooltipMap = new Map();
    this._bindGlobalEvents();
  }

  setZoom(hours) {
    const next = Number(hours) || 24;
    if (this.zoomHours === next) return;
    this.zoomHours = next;
    this.hasAutoCentered = false;
    this.lastVisibleStartMs = null;
    this._pendingZoomAnim = true;
  }

  getRailWidth() {
    if (typeof window === 'undefined') return 240;
    return window.innerWidth <= 640 ? 92 : window.innerWidth <= 820 ? 184 : 240;
  }

  needsResizeRender() {
    if (!this.windowStartMs || !this.canvasWidth) return false;
    const nextRailWidth = this.getRailWidth();
    if (this.lastRailWidth && nextRailWidth !== this.lastRailWidth) return true;
    const vp = this.mountEl.querySelector('#gantt-viewport');
    const vpWidth = vp
      ? vp.clientWidth
      : Math.max(320, (this.mountEl.clientWidth || 940) - nextRailWidth);
    return vpWidth > this.canvasWidth - 48;
  }

  _bindGlobalEvents() {
    this.mountEl.addEventListener('click', (e) => {
      const queryBtn = e.target.closest('[data-gantt-query]');
      if (queryBtn) {
        e.stopPropagation();
        const paneKey = queryBtn.dataset.paneKey;
        const explicitMode = queryBtn.dataset.ganttQuery;
        const mode = explicitMode === 'live' || explicitMode === 'readonly' ? explicitMode : undefined;
        this.callbacks.onQueryPane?.(paneKey, mode);
        return;
      }

      const diamond = e.target.closest('[data-gantt-diamond]');
      if (diamond) {
        e.stopPropagation();
        this.hideTooltip();
        this.callbacks.onSelectTask?.(diamond.dataset.paneKey, { focusIntervention: true });
        return;
      }

      const donePill = e.target.closest('[data-gantt-done-pill]');
      if (donePill) {
        e.stopPropagation();
        this.hideTooltip();
        this.callbacks.onSelectTask?.(donePill.dataset.paneKey, { focusIntervention: false });
        return;
      }

      const bar = e.target.closest('[data-gantt-bar]');
      if (bar) {
        e.stopPropagation();
        this.hideTooltip();
        this.callbacks.onSelectTask?.(bar.dataset.paneKey, { focusIntervention: false });
        return;
      }

      const railRow = e.target.closest('[data-gantt-row]');
      if (railRow) {
        if (Date.now() < this._justDraggedUntil) return;
        this.hideTooltip();
        this.callbacks.onSelectTask?.(railRow.dataset.paneKey, { focusIntervention: false });
      }
    });

    const clearDropIndicators = () => {
      for (const el of this.mountEl.querySelectorAll('.gantt-rail-row, .gantt-lane')) {
        el.classList.remove('is-drop-before', 'is-drop-after', 'is-dragging');
      }
    };

    const findMatchingLane = (paneKey) => {
      if (!paneKey) return null;
      const esc =
        typeof CSS !== 'undefined' && CSS.escape
          ? CSS.escape(paneKey)
          : paneKey.replace(/"/g, '\\"');
      return this.mountEl.querySelector(`.gantt-lane[data-pane-key="${esc}"]`);
    };

    this.mountEl.addEventListener('dragstart', (e) => {
      const row = e.target.closest('.gantt-rail-row[data-pane-key]');
      if (!row) return;
      this._draggedPaneKey = row.dataset.paneKey;
      row.classList.add('is-dragging');
      this.hideTooltip();
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', this._draggedPaneKey);
      }
    });

    this.mountEl.addEventListener('dragover', (e) => {
      const row = e.target.closest('.gantt-rail-row[data-pane-key]');
      if (!row || !this._draggedPaneKey || row.dataset.paneKey === this._draggedPaneKey) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      const rect = row.getBoundingClientRect();
      const after = e.clientY > rect.top + rect.height / 2;
      for (const el of this.mountEl.querySelectorAll('.gantt-rail-row, .gantt-lane')) {
        el.classList.remove('is-drop-before', 'is-drop-after');
      }
      const cls = after ? 'is-drop-after' : 'is-drop-before';
      row.classList.add(cls);
      const lane = findMatchingLane(row.dataset.paneKey);
      if (lane) lane.classList.add(cls);
    });

    this.mountEl.addEventListener('dragleave', (e) => {
      const row = e.target.closest('.gantt-rail-row[data-pane-key]');
      if (row && !row.contains(e.relatedTarget)) {
        row.classList.remove('is-drop-before', 'is-drop-after');
        const lane = findMatchingLane(row.dataset.paneKey);
        if (lane) lane.classList.remove('is-drop-before', 'is-drop-after');
      }
    });

    this.mountEl.addEventListener('drop', (e) => {
      const row = e.target.closest('.gantt-rail-row[data-pane-key]');
      if (!row) return;
      e.preventDefault();
      const draggedKey = this._draggedPaneKey || e.dataTransfer?.getData('text/plain');
      const targetKey = row.dataset.paneKey;
      const after = row.classList.contains('is-drop-after');
      this._justDraggedUntil = Date.now() + 260;
      this._draggedPaneKey = null;
      clearDropIndicators();

      if (!draggedKey || !targetKey || draggedKey === targetKey) return;
      const ordered = [...this.lastOrderedPanes];
      const fromIdx = ordered.findIndex((p) => p.paneKey === draggedKey);
      const targetObj = ordered.find((p) => p.paneKey === targetKey);
      if (fromIdx === -1 || !targetObj) return;

      const [moved] = ordered.splice(fromIdx, 1);
      let destIdx = ordered.findIndex((p) => p.paneKey === targetKey);
      if (after) destIdx += 1;
      ordered.splice(destIdx, 0, moved);

      // Check whether resulting order is still contiguous per server host
      const seenHosts = new Set();
      let prevHost = null;
      let isServerGrouped = true;
      for (const p of ordered) {
        if (p.host !== prevHost) {
          if (seenHosts.has(p.host)) {
            isServerGrouped = false;
            break;
          }
          seenHosts.add(p.host);
          prevHost = p.host;
        }
      }

      const movedAcrossHosts = moved.host !== targetObj.host || !isServerGrouped;
      this.callbacks.onReorderPanes?.({
        paneKeys: ordered.map((p) => p.paneKey),
        movedAcrossHosts,
      });
    });

    this.mountEl.addEventListener('dragend', () => {
      this._justDraggedUntil = Date.now() + 180;
      this._draggedPaneKey = null;
      clearDropIndicators();
    });

    this.mountEl.addEventListener('mouseover', (e) => {
      const target = e.target.closest('[data-tt-id]');
      if (!target) return;
      if (target.hasAttribute('data-gantt-diamond') || target.hasAttribute('data-gantt-done-pill')) {
        e.stopPropagation();
      }
      const html = this.tooltipMap.get(target.dataset.ttId);
      if (html) this._showTooltip(html, e, target);
    });

    this.mountEl.addEventListener('mousemove', (e) => {
      if (!this.tooltipEl.hidden) {
        this._positionTooltip(e.clientX, e.clientY);
      }
    });

    this.mountEl.addEventListener('mouseout', (e) => {
      const leaving = e.target.closest('[data-tt-id]');
      if (!leaving) return;
      const entering = e.relatedTarget?.closest?.('[data-tt-id]');
      if (entering !== leaving) {
        this.hideTooltip();
      }
    });
  }

  _showTooltip(html, ev, targetEl = null) {
    this.tooltipEl.innerHTML = html;
    // Keep running-stage tooltip's timeline % synchronized with the current clock on hover
    const livePctEl = this.tooltipEl.querySelector('[data-tt-live-pct]');
    if (livePctEl && targetEl?.dataset?.startMs && targetEl?.dataset?.endMs) {
      const start = Number(targetEl.dataset.startMs);
      const end = Number(targetEl.dataset.endMs);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        const livePct = Math.max(0, Math.min(100, ((Date.now() - start) / (end - start)) * 100));
        livePctEl.textContent = `${Math.round(livePct)}%`;
      }
    }
    // Reset coordinates before measuring so previous right-edge placement never compresses max-content
    this.tooltipEl.style.left = '0px';
    this.tooltipEl.style.top = '0px';
    this.tooltipEl.hidden = false;
    this._positionTooltip(ev.clientX, ev.clientY);
  }

  _positionTooltip(clientX, clientY) {
    const pad = 12;
    const rect = this.tooltipEl.getBoundingClientRect();
    let left = clientX + 14;
    let top = clientY + 14;
    if (left + rect.width + pad > window.innerWidth) {
      left = clientX - rect.width - 14;
    }
    if (top + rect.height + pad > window.innerHeight) {
      top = clientY - rect.height - 14;
    }
    const maxLeft = Math.max(pad, window.innerWidth - rect.width - pad);
    const maxTop = Math.max(pad, window.innerHeight - rect.height - pad);
    left = Math.max(pad, Math.min(maxLeft, left));
    top = Math.max(pad, Math.min(maxTop, top));
    this.tooltipEl.style.left = `${Math.round(left)}px`;
    this.tooltipEl.style.top = `${Math.round(top)}px`;
  }

  hideTooltip() {
    this.tooltipEl.hidden = true;
  }

  render(state, nowMs = Date.now(), { highlightedPaneKey, queryMode, customOrder } = {}) {
    if (highlightedPaneKey !== undefined) {
      this.highlightedPaneKey = highlightedPaneKey;
    }
    if (queryMode !== undefined) {
      this.queryMode = queryMode === 'live' ? 'live' : 'readonly';
    }
    if (customOrder !== undefined) {
      this.customOrder = Boolean(customOrder);
    }
    const rawPinned = state?.config?.pinnedPanes || [];
    if (rawPinned.length === 0) {
      this.lastOrderedPanes = [];
      this.mountEl.innerHTML =
        `<div class="gantt-empty">${escapeHtml(t('gantt.empty'))}</div>`;
      return;
    }

    const reports = state.reports || {};

    // Default: group strictly by config.servers host order, then CUDA index ascending (#213).
    // Custom free order: honor exact config.pinnedPanes order when user explicitly dragged rows.
    let pinned;
    if (this.customOrder) {
      pinned = [...rawPinned];
    } else {
      const serverOrder = new Map(
        (state?.config?.servers || []).map((s, idx) => [s.host, idx])
      );
      const fallbackIndexMap = new Map(rawPinned.map((p, idx) => [p.paneKey, idx]));
      pinned = [...rawPinned].sort((a, b) => {
        const ao = serverOrder.has(a.host) ? serverOrder.get(a.host) : 9999;
        const bo = serverOrder.has(b.host) ? serverOrder.get(b.host) : 9999;
        if (ao !== bo) return ao - bo;
        return comparePanesByCudaAsc(a, b, reports, fallbackIndexMap);
      });
    }
    this.lastOrderedPanes = pinned;

    // Preserve exact visible time anchor if user already viewed/scrolled the timeline
    const existingVp = this.mountEl.querySelector('.gantt-viewport');
    if (existingVp && this.hasAutoCentered && this.windowStartMs > 0 && this.pxPerHour > 0) {
      this.lastScrollLeft = existingVp.scrollLeft;
      this.lastVisibleStartMs =
        this.windowStartMs + (existingVp.scrollLeft / this.pxPerHour) * HOUR_MS;
    }

    const queryStatus = state.queryStatus || {};
    const interventionStates = state.interventionStates || {};
    const alertLeadMinutes = state.config?.alertLeadMinutes || 60;

    // Pre-compute rows, stage segments, and intervention markers
    const rows = pinned.map((pin) => {
      const envelope = reports[pin.paneKey];
      const parsed = getReportParsed(envelope);
      const qState = queryStatus[pin.paneKey];
      const taskName = parsed?.task_name || pin.label || pin.target;
      const segments = parsed ? computeStageSegments(parsed, nowMs) : [];
      const markers = parsed
        ? computeInterventionMarkers({
            parsed,
            segments,
            interventionState: interventionStates[pin.paneKey],
            alertLeadMinutes,
            nowMs,
            paneMeta: {
              paneKey: pin.paneKey,
              host: pin.host,
              target: pin.target,
              taskName,
            },
          })
        : [];
      return { pin, envelope, parsed, qState, taskName, segments, markers };
    });

    // Determine timeline window boundaries with generous horizon so canvasWidth always exceeds
    // wide desktop viewports (even with both sidebars collapsed at 2048px–2560px) while keeping
    // pxPerHour and windowStartMs strictly independent of viewport width (#184).
    const pastPadHours =
      this.zoomHours <= 12 ? 6 : this.zoomHours <= 24 ? 10 : this.zoomHours <= 48 ? 16 : 48;
    const futureMinHours =
      this.zoomHours <= 12 ? 36 : this.zoomHours <= 24 ? 62 : this.zoomHours <= 48 ? 112 : 264;
    let minMs = nowMs - pastPadHours * HOUR_MS;
    let maxMs = nowMs + futureMinHours * HOUR_MS;

    for (const r of rows) {
      for (const seg of r.segments) {
        if (seg.startMs < minMs) minMs = Math.max(seg.startMs - HOUR_MS, nowMs - 7 * DAY_MS);
        if (seg.endMs > maxMs) maxMs = Math.min(seg.endMs + 2 * HOUR_MS, nowMs + 14 * DAY_MS);
      }
      for (const m of r.markers) {
        if (m.etaMs > maxMs) maxMs = Math.min(m.etaMs + 2 * HOUR_MS, nowMs + 14 * DAY_MS);
      }
    }

    // Align windowStartMs down to clean hour boundary
    const startDate = new Date(minMs);
    startDate.setMinutes(0, 0, 0);
    this.windowStartMs = startDate.getTime();
    this.windowEndMs = maxMs;

    const mountWidth = this.mountEl.clientWidth || 940;
    const railWidth = this.getRailWidth();
    const viewportWidth = Math.max(320, mountWidth - railWidth);

    this.pxPerHour = getPxPerHourForZoom(this.zoomHours);
    // On ultra-wide monitors (e.g. 4K+), expand ONLY the right horizon so pxPerHour & startMs never shift
    const minHorizonHours = Math.ceil((viewportWidth + 640) / this.pxPerHour);
    const minEndMs = this.windowStartMs + minHorizonHours * HOUR_MS;
    if (this.windowEndMs < minEndMs) {
      this.windowEndMs = minEndMs;
    }

    const totalHours = Math.max(this.zoomHours, (this.windowEndMs - this.windowStartMs) / HOUR_MS);
    let canvasWidth = Math.ceil(totalHours * this.pxPerHour) + 40;
    this.lastRailWidth = railWidth;

    const msToX = (ms) => ((ms - this.windowStartMs) / HOUR_MS) * this.pxPerHour;
    const nowX = msToX(nowMs);

    // Tick interval based on zoom
    const tickStepHours =
      this.zoomHours <= 12 ? 1 : this.zoomHours <= 24 ? 2 : this.zoomHours <= 48 ? 4 : 12;

    const ticks = [];
    const firstTick = new Date(this.windowStartMs);
    const rem = firstTick.getHours() % tickStepHours;
    if (rem !== 0) firstTick.setHours(firstTick.getHours() + (tickStepHours - rem));
    firstTick.setMinutes(0, 0, 0);

    for (let t = firstTick.getTime(); t <= this.windowEndMs; t += tickStepHours * HOUR_MS) {
      const d = new Date(t);
      const x = msToX(t);
      const isDay = d.getHours() === 0;
      const dayLabel = isDay ? this._formatDayHeading(t, nowMs) : '';
      const hourLabel = formatClockHm(t);
      ticks.push({ t, x, isDay, dayLabel, hourLabel });
    }

    this.tooltipMap.clear();
    let ttSeq = 0;

    const telemetry = state.telemetry || {};
    const taskFailedPaneKeys = new Set(
      (Array.isArray(state.alerts) ? state.alerts : [])
        .filter((a) => a.type === 'task_failed')
        .map((a) => a.paneKey)
    );

    // Build Left Rail HTML
    const railRowsHtml = rows
      .map((r, rowIdx) => {
        const dotCls = r.qState?.state === 'running'
          ? 'dot-info'
          : TASK_DOT_CLASS[r.parsed?.status] || 'dot-muted';
        const hasUrgentMarker = r.markers.some((m) => m.isUrgent && !m.isHandled);
        const finalDot = hasUrgentMarker ? 'dot-warn' : dotCls;
        const zebraCls = rowIdx % 2 === 1 ? ' is-zebra' : '';
        const hostBoundaryCls =
          rowIdx > 0 && rows[rowIdx - 1].pin.host !== r.pin.host ? ' is-host-boundary' : '';
        const hlCls =
          this.highlightedPaneKey && r.pin.paneKey === this.highlightedPaneKey
            ? ' is-highlighted'
            : '';

        // Build crisp CUDA index badge with live GPU telemetry tooltip
        const rawIndices = Array.isArray(r.parsed?.gpu_indices) ? r.parsed.gpu_indices : [];
        const gpuIndices = Array.from(
          new Set(rawIndices.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n >= 0))
        ).sort((a, b) => a - b);

        let cudaBadgeHtml = '';
        if (gpuIndices.length > 0) {
          const hostTel = telemetry[r.pin.host];
          const hostGpus = Array.isArray(hostTel?.gpus) ? hostTel.gpus : [];
          const gpuMap = new Map(hostGpus.map((g) => [g.index, g]));
          const matchedGpus = gpuIndices.map((idx) => gpuMap.get(idx)).filter(Boolean);

          const isConfirmedFailed =
            taskFailedPaneKeys.has(r.pin.paneKey) || r.parsed?.status === 'failed';
          const allIdleWhileRunning =
            !isConfirmedFailed &&
            r.parsed?.status === 'running' &&
            hostTel?.reachable &&
            matchedGpus.length === gpuIndices.length &&
            matchedGpus.every((g) => (g.utilPct || 0) < 5 && (g.memUsedMiB || 0) < 1500);
          const anyActive = matchedGpus.some(
            (g) => (g.utilPct || 0) >= 10 || (g.memUsedMiB || 0) >= 2000
          );

          const badgeStateCls = isConfirmedFailed
            ? ' is-drop'
            : allIdleWhileRunning
              ? ' is-idle-done'
              : anyActive
                ? ' is-active'
                : '';

          const tipLines = gpuIndices.map((idx) => {
            const g = gpuMap.get(idx);
            if (!g) return `CUDA ${idx}`;
            const util = Number.isFinite(g.utilPct) ? `${Math.round(g.utilPct)}%` : '--';
            const vram = `${formatGiB(g.memUsedMiB)}/${formatGiB(g.memTotalMiB)}G`;
            const temp = g.tempC !== null && g.tempC !== undefined ? `${g.tempC}°C` : '--°C';
            return t('gantt.cudaTipLine', { idx, util, vram, temp });
          });
          if (isConfirmedFailed) {
            tipLines.push(t('gantt.cudaTipFailed'));
          } else if (allIdleWhileRunning) {
            tipLines.push(
              t('gantt.cudaTipIdleDone', { indices: gpuIndices.join(',') })
            );
          }

          cudaBadgeHtml = `<span class="gantt-cuda-badge${badgeStateCls} tabular-nums" title="${escapeAttr(tipLines.join('\n'))}">${CUDA_CHIP_SVG}<span>CUDA ${escapeHtml(gpuIndices.join(','))}</span></span>`;
        } else if (r.parsed) {
          cudaBadgeHtml = `<span class="gantt-cuda-badge is-empty" title="${escapeAttr(t('gantt.unboundGpu'))}">—</span>`;
        }

        const targetDisplay = r.pin.trainTarget ? `${r.pin.target} → ${r.pin.trainTarget}` : r.pin.target;
        const locText = `${r.pin.host} · ${targetDisplay}`;
        return `
          <div class="gantt-rail-row${zebraCls}${hostBoundaryCls}${hlCls}" draggable="true" data-gantt-row="1" data-pane-key="${escapeAttr(r.pin.paneKey)}" title="${escapeAttr(t('gantt.rowTitleDrag', { loc: locText, name: r.taskName }))}">
            <div class="gantt-rail-top">
              <span class="gantt-drag-grip" aria-hidden="true">${GANTT_GRIP_SVG}</span>
              <span class="status-dot ${finalDot}"></span>
              <span class="gantt-rail-name">${escapeHtml(r.taskName)}</span>
              <span class="gantt-rail-host-mobile mono truncate">${escapeHtml(r.pin.host)}</span>
            </div>
            <div class="gantt-rail-sub">
              <span class="gantt-rail-loc mono truncate" title="${escapeAttr(locText)}">${escapeHtml(locText)}</span>
              ${cudaBadgeHtml}
            </div>
          </div>
        `;
      })
      .join('');

    // Build Time Axis HTML
    const axisHtml = ticks
      .map(
        (tk) => `
          <div class="gantt-tick ${tk.isDay ? 'is-day' : ''}" style="left:${tk.x.toFixed(1)}px">
            ${tk.dayLabel ? `<span class="gantt-tick-day">${escapeHtml(tk.dayLabel)}</span>` : ''}
            <span class="gantt-tick-hour">${escapeHtml(tk.hourLabel)}</span>
          </div>
        `
      )
      .join('');

    const gridlinesHtml = ticks
      .map(
        (tk) =>
          `<div class="gantt-gridline ${tk.isDay ? 'is-day' : ''}" style="left:${tk.x.toFixed(1)}px"></div>`
      )
      .join('');

    // Build Lanes HTML
    const lanesHtml = rows
      .map((r, rowIdx) => {
        const zebraCls = rowIdx % 2 === 1 ? ' is-zebra' : '';
        const hostBoundaryCls =
          rowIdx > 0 && rows[rowIdx - 1].pin.host !== r.pin.host ? ' is-host-boundary' : '';
        const hlCls =
          this.highlightedPaneKey && r.pin.paneKey === this.highlightedPaneKey
            ? ' is-highlighted'
            : '';
        const isQuerying = r.qState?.state === 'running';
        if (!r.parsed || r.segments.length === 0) {
          const leftPx = Math.max(8, nowX + 8);
          return `
            <div class="gantt-lane${zebraCls}${hostBoundaryCls}${hlCls}" data-pane-key="${escapeAttr(r.pin.paneKey)}">
              <div class="gantt-placeholder" style="left:${leftPx.toFixed(1)}px">
                ${
                  isQuerying
                    ? `<span class="spinner"></span><span class="gantt-placeholder-text">${escapeHtml(r.qState.step || t('gantt.analyzing'))}</span>`
                    : `<span class="gantt-placeholder-text">${escapeHtml(t('gantt.waitingReport'))}</span>
                       <button type="button" class="btn btn-accent-tint btn-sm" data-gantt-query="readonly" data-pane-key="${escapeAttr(r.pin.paneKey)}" title="${escapeAttr(t('gantt.queryCurrentTitle'))}">${escapeHtml(t('gantt.queryCurrent'))}</button>`
                }
              </div>
            </div>
          `;
        }

        // Partition markers: stage-attached diamonds hug the right exterior edge of their owning bar;
        // unattached markers sit on the lane right-hugging their timestamp.
        const attachedByStage = new Map();
        const looseMarkers = [];
        for (const m of r.markers) {
          if (
            Number.isInteger(m.stageIndex) &&
            m.stageIndex >= 0 &&
            m.stageIndex < r.segments.length &&
            !attachedByStage.has(m.stageIndex)
          ) {
            attachedByStage.set(m.stageIndex, m);
          } else if (
            !Number.isInteger(m.stageIndex) ||
            m.stageIndex < 0 ||
            m.stageIndex >= r.segments.length
          ) {
            looseMarkers.push(m);
          }
        }

        const buildDiamondHtml = (m, { attached = false, leftPx = 0 } = {}) => {
          const ttId = `gtt-${++ttSeq}`;
          const cd = formatCountdown(m.etaMs, nowMs);
          const stateBadge = m.isHandled
            ? `<span class="pill pill-ok">${escapeHtml(t('gantt.markerHandled'))}</span>`
            : m.isSnoozed
              ? `<span class="pill pill-neutral">${escapeHtml(t('gantt.markerSnoozed'))}</span>`
              : m.isUrgent
                ? `<span class="pill pill-danger">${escapeHtml(t('gantt.markerUrgent'))}</span>`
                : `<span class="pill pill-warn">${escapeHtml(t('gantt.markerPlanned'))}</span>`;

          const optsHtml =
            m.decisionOptions.length > 0
              ? `<ul class="tt-list">${m.decisionOptions.map((o) => `<li>${escapeHtml(o)}</li>`).join('')}</ul>`
              : '';

          this.tooltipMap.set(
            ttId,
            `
              <div class="tt-head">
                <div class="tt-title-group">
                  <span class="gtt-diamond" aria-hidden="true">◆</span>
                  <div class="gtt-title">${escapeHtml(m.taskName)}</div>
                </div>
                <div class="tt-badge-wrap">${stateBadge}</div>
              </div>
              <div class="tt-meta">
                ${escapeHtml(t('gantt.markerMeta', { host: m.host, clock: formatExactClock(m.etaMs, nowMs), countdown: cd.text }))}
                ${m.etaWindow ? ` (${escapeHtml(m.etaWindow)})` : ''}
              </div>
              <div class="tt-body">${escapeHtml(m.reason)}</div>
              ${optsHtml}
              <div class="tt-hint">${escapeHtml(t('gantt.markerHint'))}</div>
            `
          );

          const mCls = [
            'gantt-diamond',
            attached ? 'is-attached' : 'is-lane-marker',
            m.isUrgent ? 'is-urgent' : '',
            m.isHandled ? 'is-handled' : '',
            m.kind === 'stage' ? 'is-stage-marker' : '',
          ]
            .filter(Boolean)
            .join(' ');

          const styleAttr = attached ? '' : ` style="left:${leftPx.toFixed(1)}px"`;
          return `
            <button type="button"
                    class="${mCls}"
                    data-gantt-diamond="1"
                    data-pane-key="${escapeAttr(m.paneKey)}"
                    data-tt-id="${ttId}"
                    aria-label="${escapeAttr(t('gantt.markerAria', { name: m.taskName, clock: formatExactClock(m.etaMs, nowMs) }))}"${styleAttr}>
              <span class="gantt-diamond-shape"></span>
            </button>
          `;
        };

        // Determine whether this task row has completed all stages (shows end-of-bar ✓ 已完成 pill)
        const { isRowCompleted, completedAtMs } = resolveRowCompletion(r.parsed, r.segments, nowMs);

        let prevVisualEnd = -Infinity;
        let prevHadDiamond = false;
        const barsHtml = r.segments
          .map((seg, segPos) => {
            const isLastBar = segPos === r.segments.length - 1;
            const rawX1 = Math.max(0, msToX(seg.startMs));
            const minGap = prevHadDiamond ? 26 : 1;
            const x1 = Number.isFinite(prevVisualEnd) ? Math.max(rawX1, prevVisualEnd + minGap) : rawX1;
            const rawX2 = msToX(seg.endMs);
            const width = Math.max(24, rawX2 - x1);
            const visualEnd = x1 + width;
            const attachedMarker = attachedByStage.get(seg.index) || null;
            prevVisualEnd = visualEnd;
            prevHadDiamond = Boolean(attachedMarker);
            const extraRight = isLastBar && isRowCompleted
              ? (attachedMarker ? 29 : 6) + 128
              : attachedMarker
                ? 34
                : 16;
            if (visualEnd + extraRight > canvasWidth) {
              canvasWidth = Math.ceil(visualEnd + extraRight);
            }

            const status = seg.status || 'pending';
            const cls =
              status === 'done'
                ? 'gantt-bar-done'
                : status === 'running'
                  ? 'gantt-bar-running is-running'
                  : status === 'blocked'
                    ? 'gantt-bar-blocked'
                    : status === 'failed'
                      ? 'gantt-bar-failed'
                      : status === 'skipped'
                        ? 'gantt-bar-skipped'
                        : 'gantt-bar-pending';

            const spanMs = Math.max(1, seg.endMs - seg.startMs);
            // Visual pixel endpoints mapped back to timestamps so the running blue fill terminates
            // flush on the vertical NOW hairline even if x1 was clamped at 0 or padded by minGap.
            const barStartMs = this.windowStartMs + (x1 / this.pxPerHour) * HOUR_MS;
            const barEndMs = this.windowStartMs + (visualEnd / this.pxPerHour) * HOUR_MS;
            const barSpanMs = Math.max(1, barEndMs - barStartMs);

            let timePct = 0;
            let liveFillPct = 0;
            if (status === 'running') {
              timePct = computeLiveStagePct(seg.stage, seg, nowMs);
              liveFillPct = Math.max(0, Math.min(100, ((nowMs - barStartMs) / barSpanMs) * 100));
            } else if (status === 'done') {
              timePct = 100;
              liveFillPct = 100;
            }

            const ttId = `gtt-${++ttSeq}`;
            const durText = formatDurationShort((seg.endMs - seg.startMs) / HOUR_MS);
            const cd = formatCountdown(seg.endMs, nowMs);
            const runningProgressHtml =
              status === 'running'
                ? `<br>${escapeHtml(t('gantt.barLiveProgress'))} <strong data-tt-live-pct="1">${Math.round(timePct)}%</strong>${
                    Number.isFinite(seg.pct)
                      ? escapeHtml(t('gantt.barMeasuredProgress', { pct: Math.round(seg.pct) }))
                      : ''
                  }`
                : '';

            this.tooltipMap.set(
              ttId,
              `
                <div class="tt-head">
                  <div class="tt-title-group">
                    <div class="gtt-title">${escapeHtml(seg.stage.name || seg.stage.id || t('stage.numbered', { n: seg.index + 1 }))}</div>
                  </div>
                  <div class="tt-badge-wrap"><span class="pill pill-neutral">${escapeHtml(getStageStatusLabel(status))}</span></div>
                </div>
                <div class="tt-meta">
                  ${escapeHtml(r.pin.host)} · ${escapeHtml(r.taskName)}<br>
                  ${escapeHtml(formatExactClock(seg.startMs, nowMs))} → ${escapeHtml(formatExactClock(seg.endMs, nowMs))}${durText ? ` (${escapeHtml(durText)})` : ''}
                  ${status === 'running' || status === 'pending' ? escapeHtml(t('gantt.barRemaining', { countdown: cd.text })) : ''}${runningProgressHtml}
                </div>
                ${seg.stage.note ? `<div class="tt-body">${escapeHtml(seg.stage.note)}</div>` : ''}
                ${seg.stage.needs_human_after ? `<div class="tt-hint">${escapeHtml(t('gantt.barNeedsHumanHint'))}</div>` : ''}
              `
            );

            const labelText = seg.stage.name || seg.stage.id || t('stage.numbered', { n: seg.index + 1 });
            const pctHtml =
              width > 56
                ? status === 'running'
                  ? `<span class="gantt-bar-pct" data-start-ms="${Math.round(seg.startMs)}" data-end-ms="${Math.round(seg.endMs)}">${Math.round(timePct)}%</span>`
                  : status === 'done'
                    ? '<span class="gantt-bar-pct">100%</span>'
                    : ''
                : '';

            const attachedDiamondHtml = attachedMarker
              ? buildDiamondHtml(attachedMarker, { attached: true })
              : '';

            let donePillHtml = '';
            if (isLastBar && isRowCompleted) {
              const doneTtId = `gtt-${++ttSeq}`;
              const doneClockHm = completedAtMs !== null ? formatClockHm(completedAtMs) : '';
              const doneExact = completedAtMs !== null ? formatExactClock(completedAtMs, nowMs) : '';
              const summaryText = r.parsed.summary || t('gantt.doneDefaultSummary');
              this.tooltipMap.set(
                doneTtId,
                `
                  <div class="tt-head">
                    <div class="tt-title-group">
                      <span class="gtt-done-icon" aria-hidden="true">✓</span>
                      <div class="gtt-title">${escapeHtml(r.taskName)}</div>
                    </div>
                    <div class="tt-badge-wrap"><span class="pill pill-ok">${escapeHtml(t('gantt.donePill'))}</span></div>
                  </div>
                  <div class="tt-meta">
                    ${escapeHtml(r.pin.host)} · ${escapeHtml(r.pin.trainTarget ? `${r.pin.target} → ${r.pin.trainTarget}` : r.pin.target)}${doneExact ? escapeHtml(t('gantt.doneCompletedAt', { clock: doneExact })) : ''}
                  </div>
                  <div class="tt-body">${escapeHtml(summaryText)}</div>
                  <div class="tt-hint">${escapeHtml(t('gantt.doneHint'))}</div>
                `
              );

              const pillAria = t('gantt.doneAria', {
                name: r.taskName,
                clockPart: doneExact ? ` (${doneExact})` : '',
              });
              donePillHtml = `
                <button type="button"
                        class="gantt-done-pill${attachedMarker ? ' has-diamond' : ''}"
                        data-gantt-done-pill="1"
                        data-pane-key="${escapeAttr(r.pin.paneKey)}"
                        data-tt-id="${doneTtId}"
                        aria-label="${escapeAttr(pillAria)}">
                  ${DONE_CHECK_SVG}
                  <span>${escapeHtml(t('gantt.donePill'))}</span>
                  ${doneClockHm ? `<span class="gantt-done-time mono tabular-nums">${escapeHtml(doneClockHm)}</span>` : ''}
                </button>
              `;
            }

            const fillHtml =
              status === 'running'
                ? `<div class="gantt-bar-progress gantt-bar-fill" data-start-ms="${Math.round(seg.startMs)}" data-end-ms="${Math.round(seg.endMs)}" data-bar-start-ms="${Math.round(barStartMs)}" data-bar-end-ms="${Math.round(barEndMs)}" style="width:${liveFillPct.toFixed(2)}%"></div>`
                : '';

            return `
              <div class="gantt-bar ${cls}"
                   data-gantt-bar="1"
                   data-pane-key="${escapeAttr(r.pin.paneKey)}"
                   data-tt-id="${ttId}"
                   data-start-ms="${Math.round(seg.startMs)}"
                   data-end-ms="${Math.round(seg.endMs)}"
                   style="left:${x1.toFixed(1)}px;width:${width.toFixed(1)}px">
                <div class="gantt-bar-clip">
                  ${fillHtml}
                  <span class="gantt-bar-label">
                    <span class="truncate">${escapeHtml(labelText)}</span>
                    ${pctHtml}
                  </span>
                </div>
                ${attachedDiamondHtml}
                ${donePillHtml}
              </div>
            `;
          })
          .join('');

        const markersHtml = looseMarkers
          .map((m) => {
            const mx = clampMs(msToX(m.etaMs), 8, canvasWidth - 28);
            return buildDiamondHtml(m, { attached: false, leftPx: mx });
          })
          .join('');

        return `<div class="gantt-lane${zebraCls}${hostBoundaryCls}${hlCls}" data-pane-key="${escapeAttr(r.pin.paneKey)}">${barsHtml}${markersHtml}</div>`;
      })
      .join('');

    this.canvasWidth = canvasWidth;
    const animateZoom = this._pendingZoomAnim;
    this._pendingZoomAnim = false;

    this.mountEl.innerHTML = `
      <div class="gantt-shell">
        <div class="gantt-rail">
          <div class="gantt-rail-head">
            <span class="gantt-rail-head-desktop-l">${escapeHtml(t('gantt.railTasks', { n: rows.length }))}</span>
            <span class="gantt-rail-head-desktop-r">${escapeHtml(t('gantt.railMetaDesktop'))}</span>
            <span class="gantt-rail-head-mobile">${escapeHtml(t('gantt.railMetaMobile'))}</span>
          </div>
          ${railRowsHtml}
        </div>
        <div class="gantt-viewport" id="gantt-viewport">
          <div class="gantt-canvas${animateZoom ? ' is-zoom-enter' : ''}" style="width:${canvasWidth}px">
            <div class="gantt-axis">
              ${axisHtml}
              <div class="gantt-now-pill" id="gantt-now-pill" style="left:${nowX.toFixed(1)}px">NOW ${escapeHtml(formatClockHms(nowMs))}</div>
            </div>
            <div class="gantt-lanes">
              ${gridlinesHtml}
              <div class="gantt-now-line" id="gantt-now-line" style="left:${nowX.toFixed(1)}px"></div>
              ${lanesHtml}
            </div>
          </div>
        </div>
      </div>
    `;

    const vp = this.mountEl.querySelector('#gantt-viewport');
    if (vp) {
      this._attachDragScroll(vp);
      if (!this.hasAutoCentered || this.lastVisibleStartMs === null) {
        this.scrollToNow(false);
        this.hasAutoCentered = true;
      } else {
        const maxScroll = Math.max(0, vp.scrollWidth - vp.clientWidth);
        const restoredLeft = Math.max(
          0,
          Math.min(
            maxScroll,
            ((this.lastVisibleStartMs - this.windowStartMs) / HOUR_MS) * this.pxPerHour
          )
        );
        vp.scrollLeft = restoredLeft;
        this.lastScrollLeft = restoredLeft;
      }
      if (animateZoom) {
        const canvasEl = vp.querySelector('.gantt-canvas');
        if (canvasEl) {
          setTimeout(() => canvasEl.classList.remove('is-zoom-enter'), 220);
        }
      }
    }
  }

  _formatDayHeading(ms, nowMs) {
    const d = new Date(ms);
    const now = new Date(nowMs);
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diff = Math.round((startTarget - startToday) / DAY_MS);
    const md = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
    if (diff === 0) return `${md} ${t('time.today')}`;
    if (diff === 1) return `${md} ${t('time.tomorrow')}`;
    if (diff === 2) return `${md} ${t('time.dayAfterTomorrow')}`;
    if (diff === -1) return `${md} ${t('time.yesterday')}`;
    return md;
  }

  _attachDragScroll(vp) {
    let dragging = false;
    let startX = 0;
    let startScroll = 0;

    vp.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      dragging = true;
      startX = e.clientX;
      startScroll = vp.scrollLeft;
      vp.classList.add('is-dragging');
    });

    const syncAnchor = () => {
      this.lastScrollLeft = vp.scrollLeft;
      if (this.windowStartMs > 0 && this.pxPerHour > 0) {
        this.lastVisibleStartMs =
          this.windowStartMs + (vp.scrollLeft / this.pxPerHour) * HOUR_MS;
      }
    };

    const stop = () => {
      if (!dragging) return;
      dragging = false;
      vp.classList.remove('is-dragging');
      syncAnchor();
    };

    vp.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      vp.scrollLeft = startScroll - (e.clientX - startX);
    });

    vp.addEventListener('mouseup', stop);
    vp.addEventListener('mouseleave', stop);
    vp.addEventListener('scroll', syncAnchor, { passive: true });
  }

  scrollToNow(smooth = true) {
    const vp = this.mountEl.querySelector('#gantt-viewport');
    if (!vp || !this.windowStartMs) return;
    const nowX = ((Date.now() - this.windowStartMs) / HOUR_MS) * this.pxPerHour;
    const maxScroll = Math.max(0, vp.scrollWidth - vp.clientWidth);
    const targetLeft = Math.max(0, Math.min(maxScroll, nowX - vp.clientWidth * 0.22));
    if (smooth && typeof vp.scrollTo === 'function') {
      vp.scrollTo({ left: targetLeft, behavior: 'smooth' });
      const pill = this.mountEl.querySelector('#gantt-now-pill');
      if (pill) {
        pill.classList.remove('is-now-pulse');
        void pill.offsetWidth;
        pill.classList.add('is-now-pulse');
        setTimeout(() => pill.classList.remove('is-now-pulse'), 620);
      }
    } else {
      vp.scrollLeft = targetLeft;
    }
    this.lastScrollLeft = targetLeft;
    if (this.pxPerHour > 0) {
      this.lastVisibleStartMs =
        this.windowStartMs + (targetLeft / this.pxPerHour) * HOUR_MS;
    }
  }

  setHighlightedPane(paneKey) {
    this.highlightedPaneKey = paneKey || null;
    for (const el of this.mountEl.querySelectorAll('.gantt-rail-row, .gantt-lane')) {
      const match = Boolean(this.highlightedPaneKey && el.dataset.paneKey === this.highlightedPaneKey);
      el.classList.toggle('is-highlighted', match);
      if (!match) el.classList.remove('is-highlight-pulse');
    }
  }

  focusPane(paneKey, { etaIso = null, state = null, nowMs = Date.now(), onZoomChanged = null } = {}) {
    if (!paneKey) {
      this.setHighlightedPane(null);
      return;
    }

    this.highlightedPaneKey = paneKey;

    // Auto-widen zoom if target ETA is beyond the current zoom window so diamond/bar is visible
    const etaMs = parseIsoMs(etaIso);
    if (etaMs !== null && state) {
      const hoursAhead = (etaMs - nowMs) / HOUR_MS;
      if (hoursAhead > this.zoomHours * 0.85) {
        const presets = [12, 24, 48, 168];
        const nextZoom = presets.find((z) => z * 0.85 >= hoursAhead) || 168;
        if (nextZoom > this.zoomHours) {
          this.zoomHours = nextZoom;
          onZoomChanged?.(nextZoom);
          this.render(state, nowMs, { highlightedPaneKey: paneKey });
        }
      }
    }

    // Apply persistent highlight + transient pulse animation on matching rail row & lane
    this.setHighlightedPane(paneKey);
    const escKey = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(paneKey) : paneKey.replace(/"/g, '\\"');
    const railRow = this.mountEl.querySelector(`.gantt-rail-row[data-pane-key="${escKey}"]`);
    const lane = this.mountEl.querySelector(`.gantt-lane[data-pane-key="${escKey}"]`);

    for (const el of [railRow, lane]) {
      if (!el) continue;
      el.classList.remove('is-highlight-pulse');
      // Force reflow so rapid re-clicks replay the crisp pulse
      void el.offsetWidth;
      el.classList.add('is-highlight-pulse');
      setTimeout(() => el.classList.remove('is-highlight-pulse'), 900);
    }

    if (railRow && typeof railRow.scrollIntoView === 'function') {
      railRow.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    // Pan horizontal viewport so target ETA (or first intervention diamond / running bar) is comfortably inside view
    const vp = this.mountEl.querySelector('#gantt-viewport');
    if (vp && this.windowStartMs) {
      let targetX = null;
      if (etaMs !== null) {
        targetX = ((etaMs - this.windowStartMs) / HOUR_MS) * this.pxPerHour;
      } else if (lane) {
        const anchor =
          lane.querySelector('.gantt-diamond') ||
          lane.querySelector('.gantt-bar-running') ||
          lane.querySelector('.gantt-bar');
        if (anchor) {
          const parentBar = anchor.classList.contains('is-attached')
            ? anchor.closest('.gantt-bar')
            : null;
          if (parentBar) {
            targetX = parseFloat(parentBar.style.left || '0') + (parentBar.offsetWidth || 0) + 12;
          } else {
            targetX = parseFloat(anchor.style.left || '0') + (anchor.offsetWidth || 0) * 0.5;
          }
        }
      }
      if (Number.isFinite(targetX)) {
        const margin = 48;
        const viewStart = vp.scrollLeft + margin;
        const viewEnd = vp.scrollLeft + vp.clientWidth - margin;
        if (targetX < viewStart || targetX > viewEnd) {
          const desired = Math.max(0, targetX - vp.clientWidth * 0.55);
          if (typeof vp.scrollTo === 'function') {
            vp.scrollTo({ left: desired, behavior: 'smooth' });
          } else {
            vp.scrollLeft = desired;
          }
          this.lastScrollLeft = desired;
          if (this.pxPerHour > 0) {
            this.lastVisibleStartMs =
              this.windowStartMs + (desired / this.pxPerHour) * HOUR_MS;
          }
        }
      }
    }
  }

  tickNow(nowMs = Date.now()) {
    if (!this.windowStartMs) return;
    const x = ((nowMs - this.windowStartMs) / HOUR_MS) * this.pxPerHour;
    const line = this.mountEl.querySelector('#gantt-now-line');
    const pill = this.mountEl.querySelector('#gantt-now-pill');
    if (line) line.style.left = `${x.toFixed(1)}px`;
    if (pill) {
      pill.style.left = `${x.toFixed(1)}px`;
      pill.textContent = `NOW ${formatClockHms(nowMs)}`;
    }

    for (const fillEl of this.mountEl.querySelectorAll('.gantt-bar-fill[data-start-ms][data-end-ms]')) {
      const bStart = Number(fillEl.dataset.barStartMs ?? fillEl.dataset.startMs);
      const bEnd = Number(fillEl.dataset.barEndMs ?? fillEl.dataset.endMs);
      if (Number.isFinite(bStart) && Number.isFinite(bEnd) && bEnd > bStart) {
        const pct = Math.max(0, Math.min(100, ((nowMs - bStart) / (bEnd - bStart)) * 100));
        fillEl.style.width = `${pct.toFixed(2)}%`;
      }
    }

    for (const pctEl of this.mountEl.querySelectorAll('.gantt-bar-pct[data-start-ms][data-end-ms]')) {
      const start = Number(pctEl.dataset.startMs);
      const end = Number(pctEl.dataset.endMs);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        const pct = computeLiveStagePct({ status: 'running' }, { startMs: start, endMs: end }, nowMs);
        pctEl.textContent = `${Math.round(pct)}%`;
      }
    }
  }
}
