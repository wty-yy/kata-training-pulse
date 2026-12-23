import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeStageSegments,
  resolveStageTimeline,
  resolveRowCompletion,
  isMarkerHandled,
  computeInterventionMarkers,
  GanttTimeline,
} from '../public/js/gantt.js';
import { formatClockHm } from '../public/js/api.js';
import { getLang, setLang } from '../public/js/i18n.js';

const HOUR_MS = 3600 * 1000;
const MIN_SEG_MS = 0.25 * HOUR_MS;

function makePaneMeta(paneKey = 'gpu-node-a::go2:1.4', taskName = 'Go2 Skill-MoE') {
  const [host, target] = paneKey.split('::');
  return { paneKey, host, target, taskName };
}

function createFakeGanttDom() {
  const mountEl = {
    clientWidth: 1400,
    innerHTML: '',
    addEventListener() {},
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  const tooltipEl = {
    hidden: true,
    innerHTML: '',
    style: {},
    querySelector() {
      return null;
    },
    getBoundingClientRect() {
      return { width: 200, height: 100 };
    },
  };
  return { mountEl, tooltipEl };
}

function makeGo2FailingSnapshot() {
  return {
    reported_at: '2026-12-19T12:10:48+08:00',
    task_name: 'Go2 Skill-MoE post12',
    status: 'completed',
    overall_progress_pct: 100,
    overall_eta_iso: '2026-12-19T12:08:27+08:00',
    gpu_indices: [7],
    summary: 'Stage 3 训练已正常完成，等待 12:14 定时评测',
    human_intervention: {
      needed: false,
      urgency: 'none',
      eta_iso: null,
      eta_window: '无需立即介入，等待 12:14 CST 自动评测结果',
      stage_id: 'post12_eval',
      reason: 'Stage 3 训练已正常完成，将于 ~12:14 CST 唤醒导出 ONNX 并执行全量评测。',
      decision_options: ['等待 12:14 CST 自动评测完成', '提前手动触发 ONNX 导出与评测'],
    },
    stages: [
      {
        id: 'stage2_distill',
        name: 'Stage 2 蒸馏',
        status: 'done',
        start_iso: '2026-12-18T12:13:08+08:00',
        eta_iso: '2026-12-18T21:38:00+08:00',
        duration_hours: 9.41,
        needs_human_after: false,
      },
      {
        id: 'stage3_finetune',
        name: 'Stage 3 PPO 微调',
        status: 'done',
        start_iso: '2026-12-18T21:38:57+08:00',
        eta_iso: '2026-12-19T12:08:27+08:00',
        duration_hours: 14.49,
        needs_human_after: false,
      },
      {
        id: 'post12_eval',
        name: '生产 ONNX 导出与 G1-G17/G11b/G15c 全量评测',
        status: 'pending',
        start_iso: null,
        eta_iso: null,
        duration_hours: null,
        needs_human_after: true,
      },
    ],
  };
}

function assertSegmentInvariants(segments, label = '') {
  assert.ok(Array.isArray(segments) && segments.length > 0, `${label}: expected non-empty segments`);
  for (const seg of segments) {
    assert.ok(Number.isFinite(seg.startMs), `${label} seg[${seg.index}]: finite startMs`);
    assert.ok(Number.isFinite(seg.endMs), `${label} seg[${seg.index}]: finite endMs`);
    assert.ok(
      seg.endMs - seg.startMs >= MIN_SEG_MS,
      `${label} seg[${seg.index}] (${seg.stage?.id}): duration ${(seg.endMs - seg.startMs) / HOUR_MS}h < 0.25h`
    );
  }
}

// ============================================================================
// 1. computeStageSegments: go2:1.4 regression & pending anchor semantics
// ============================================================================

test('computeStageSegments: go2:1.4 legacy completed + trailing pending never inverts or drifts with NOW', () => {
  const snapshot = makeGo2FailingSnapshot();
  const t1 = Date.parse('2026-12-19T17:01:03+08:00');
  const t2 = Date.parse('2026-12-19T19:30:00+08:00');
  const t3 = Date.parse('2026-12-19T23:45:00+08:00');

  const segs1 = computeStageSegments(snapshot, t1);
  const segs2 = computeStageSegments(snapshot, t2);
  const segs3 = computeStageSegments(snapshot, t3);

  assertSegmentInvariants(segs1, 'go2@17:01');
  assertSegmentInvariants(segs2, 'go2@19:30');
  assertSegmentInvariants(segs3, 'go2@23:45');

  assert.equal(segs1.length, 3);
  assert.equal(segs1[0].startMs, Date.parse('2026-12-18T12:13:08+08:00'));
  assert.equal(segs1[0].endMs, Date.parse('2026-12-18T21:38:00+08:00'));
  assert.equal(segs1[1].startMs, Date.parse('2026-12-18T21:38:57+08:00'));
  assert.equal(segs1[1].endMs, Date.parse('2026-12-19T12:08:27+08:00'));

  // Trailing pending stage sits sequentially after stage3_finetune (NOT dragged to NOW, NOT negative)
  assert.equal(segs1[2].startMs, Date.parse('2026-12-19T12:08:27+08:00'));
  assert.equal(segs1[2].endMs, Date.parse('2026-12-19T12:08:27+08:00') + 2.5 * HOUR_MS);

  // Zero NOW-drift across hours
  assert.deepEqual(
    segs1.map((s) => [s.startMs, s.endMs]),
    segs2.map((s) => [s.startMs, s.endMs])
  );
  assert.deepEqual(
    segs1.map((s) => [s.startMs, s.endMs]),
    segs3.map((s) => [s.startMs, s.endMs])
  );
});

test('computeStageSegments: queued/active pending anchor ignores past overall_eta_iso and adopts valid future overall_eta_iso', () => {
  const nowMs = Date.parse('2026-12-19T17:01:03+08:00');

  // Case A: queued task with stale past overall_eta_iso
  const queuedStale = {
    reported_at: '2026-12-19T12:10:48+08:00',
    status: 'queued',
    overall_eta_iso: '2026-12-19T12:08:27+08:00',
    stages: [
      {
        id: 's1',
        name: 'Stage 1',
        status: 'done',
        start_iso: '2026-12-19T08:00:00+08:00',
        eta_iso: '2026-12-19T12:08:27+08:00',
      },
      {
        id: 's2',
        name: 'Stage 2',
        status: 'pending',
        start_iso: null,
        eta_iso: null,
        duration_hours: null,
      },
    ],
  };
  const segsStale = computeStageSegments(queuedStale, nowMs);
  assertSegmentInvariants(segsStale, 'queued-stale');
  assert.equal(segsStale[1].startMs, nowMs);
  assert.equal(segsStale[1].endMs, nowMs + 3 * HOUR_MS);

  // Case B: queued task with future overall_eta_iso (> aStart + 0.25h)
  const queuedFuture = {
    reported_at: '2026-12-19T16:50:00+08:00',
    status: 'queued',
    overall_eta_iso: '2026-12-19T21:00:00+08:00',
    stages: [
      {
        id: 's1',
        name: 'Queued Train',
        status: 'pending',
        start_iso: null,
        eta_iso: null,
        duration_hours: null,
      },
    ],
  };
  const segsFuture = computeStageSegments(queuedFuture, nowMs);
  assertSegmentInvariants(segsFuture, 'queued-future');
  assert.equal(segsFuture[0].startMs, nowMs);
  assert.equal(segsFuture[0].endMs, Date.parse('2026-12-19T21:00:00+08:00'));

  // Case C: queued task with overall_eta_iso only 5 minutes after NOW (<= aStart + 0.25h)
  const queuedTooClose = {
    reported_at: '2026-12-19T16:55:00+08:00',
    status: 'queued',
    overall_eta_iso: '2026-12-19T17:06:00+08:00',
    stages: [
      {
        id: 's1',
        name: 'Queued Train',
        status: 'pending',
        start_iso: null,
        eta_iso: null,
        duration_hours: 2,
      },
    ],
  };
  const segsClose = computeStageSegments(queuedTooClose, nowMs);
  assertSegmentInvariants(segsClose, 'queued-too-close');
  assert.equal(segsClose[0].startMs, nowMs);
  assert.equal(segsClose[0].endMs, nowMs + 2 * HOUR_MS);

  // Case D: preceding stage has future eta_iso > nowMs -> pending anchor starts at max(nowMs, prevEtaMs)
  const queuedAfterFuturePrev = {
    reported_at: '2026-12-19T16:55:00+08:00',
    status: 'queued',
    overall_eta_iso: null,
    stages: [
      {
        id: 's0',
        name: 'Prev Done',
        status: 'done',
        start_iso: '2026-12-19T15:00:00+08:00',
        eta_iso: '2026-12-19T18:30:00+08:00',
      },
      {
        id: 's1',
        name: 'Next Pending',
        status: 'pending',
        start_iso: null,
        eta_iso: null,
        duration_hours: null,
      },
    ],
  };
  const segsPrev = computeStageSegments(queuedAfterFuturePrev, nowMs);
  assertSegmentInvariants(segsPrev, 'queued-prev-future');
  assert.equal(segsPrev[1].startMs, Date.parse('2026-12-19T18:30:00+08:00'));
  assert.equal(segsPrev[1].endMs, Date.parse('2026-12-19T18:30:00+08:00') + 3 * HOUR_MS);
});

test('computeStageSegments: degenerate 0-duration, short eval windows, inverted timestamps, skipped & empty stages all obey >= 0.25h invariant', () => {
  const nowMs = Date.parse('2026-12-19T17:01:03+08:00');

  // Scenario: gpu-node-b::g1:1.2 waiting_human with start_iso === eta_iso and duration_hours: 0
  const zeroDurPending = {
    reported_at: '2026-12-18T09:44:24+08:00',
    status: 'waiting_human',
    overall_eta_iso: '2026-12-18T05:28:34+08:00',
    stages: [
      {
        id: 'train',
        status: 'done',
        start_iso: '2026-12-17T22:25:00+08:00',
        eta_iso: '2026-12-18T05:19:00+08:00',
        duration_hours: 6.9,
      },
      {
        id: 'eval',
        status: 'done',
        start_iso: '2026-12-18T05:22:12+08:00',
        eta_iso: '2026-12-18T05:28:34+08:00',
        duration_hours: 0.11,
      },
      {
        id: 'next_round',
        status: 'pending',
        start_iso: '2026-12-18T09:44:24+08:00',
        eta_iso: '2026-12-18T09:44:24+08:00',
        duration_hours: 0,
      },
    ],
  };
  const segsZero = computeStageSegments(zeroDurPending, nowMs);
  assertSegmentInvariants(segsZero, 'zero-dur-pending');
  assert.equal(segsZero[2].startMs, Date.parse('2026-12-18T09:44:24+08:00'));
  assert.equal(segsZero[2].endMs, Date.parse('2026-12-18T09:44:24+08:00') + 3 * HOUR_MS);

  // Scenario: gpu-node-a::g1:1.1 short explicit 7.5-min pending eval window
  const shortPendingEval = {
    reported_at: '2026-12-19T01:31:42+08:00',
    status: 'completed',
    overall_eta_iso: '2026-12-19T01:55:00+08:00',
    stages: [
      {
        id: 'train',
        status: 'done',
        start_iso: '2026-12-18T11:30:00+08:00',
        eta_iso: '2026-12-19T01:31:42+08:00',
        duration_hours: 14,
      },
      {
        id: 'eval',
        status: 'pending',
        start_iso: '2026-12-19T01:47:27+08:00',
        eta_iso: '2026-12-19T01:55:00+08:00',
        duration_hours: 0.13,
      },
    ],
  };
  const segsShortEval = computeStageSegments(shortPendingEval, nowMs);
  assertSegmentInvariants(segsShortEval, 'short-pending-eval');
  assert.equal(segsShortEval[1].startMs, Date.parse('2026-12-19T01:47:27+08:00'));
  assert.equal(segsShortEval[1].endMs - segsShortEval[1].startMs, MIN_SEG_MS);

  // Very short done anchor preserves real completion timestamp (endMs)
  const shortDone = {
    reported_at: '2026-12-18T09:44:24+08:00',
    status: 'completed',
    overall_eta_iso: '2026-12-18T03:51:00+08:00',
    stages: [
      {
        id: 'train',
        status: 'done',
        start_iso: '2026-12-16T18:23:10+08:00',
        eta_iso: '2026-12-18T03:51:00+08:00',
        duration_hours: 33.3,
      },
      {
        id: 'eval',
        status: 'done',
        start_iso: '2026-12-18T03:55:38+08:00',
        eta_iso: '2026-12-18T03:57:04+08:00',
        duration_hours: 0.02,
      },
    ],
  };
  const segsShortDone = computeStageSegments(shortDone, nowMs);
  assertSegmentInvariants(segsShortDone, 'short-done');
  assert.equal(segsShortDone[1].endMs, Date.parse('2026-12-18T03:57:04+08:00'));

  // Corrupt inverted timestamps on pending, running, done, and trailing skipped stages
  const invertedPending = {
    reported_at: '2026-12-19T16:00:00+08:00',
    status: 'queued',
    stages: [
      {
        id: 'bad_pending',
        status: 'pending',
        start_iso: '2026-12-19T19:00:00+08:00',
        eta_iso: '2026-12-19T15:00:00+08:00',
      },
    ],
  };
  assertSegmentInvariants(computeStageSegments(invertedPending, nowMs), 'inverted-pending');

  const invertedRunning = {
    reported_at: '2026-12-19T16:00:00+08:00',
    status: 'running',
    overall_eta_iso: '2026-12-19T11:00:00+08:00',
    stages: [
      {
        id: 'bad_running',
        status: 'running',
        start_iso: '2026-12-19T16:00:00+08:00',
        eta_iso: '2026-12-19T14:00:00+08:00',
      },
    ],
  };
  assertSegmentInvariants(computeStageSegments(invertedRunning, nowMs), 'inverted-running');

  const trailingSkipped = {
    reported_at: '2026-12-19T14:00:00+08:00',
    status: 'completed',
    stages: [
      {
        id: 's1',
        status: 'done',
        start_iso: '2026-12-19T08:00:00+08:00',
        eta_iso: '2026-12-19T12:00:00+08:00',
      },
      {
        id: 's2',
        status: 'skipped',
        start_iso: null,
        eta_iso: null,
      },
    ],
  };
  const segsSkipped = computeStageSegments(trailingSkipped, nowMs);
  assertSegmentInvariants(segsSkipped, 'trailing-skipped');
  assert.equal(segsSkipped[0].endMs, Date.parse('2026-12-19T12:00:00+08:00'));
  assert.equal(segsSkipped[1].startMs, Date.parse('2026-12-19T12:00:00+08:00'));

  const allSkipped = {
    reported_at: '2026-12-19T14:00:00+08:00',
    status: 'completed',
    stages: [
      { id: 'sk1', status: 'skipped' },
      { id: 'sk2', status: 'skipped' },
    ],
  };
  assertSegmentInvariants(computeStageSegments(allSkipped, nowMs), 'all-skipped');

  // Empty stages across statuses (including queued with past overall_eta_iso)
  for (const status of ['completed', 'queued', 'running', 'waiting_human', 'failed']) {
    const emptyStagesReport = {
      reported_at: '2026-12-19T12:00:00+08:00',
      status,
      overall_eta_iso: '2026-12-19T11:00:00+08:00',
      stages: [],
    };
    const segs = computeStageSegments(emptyStagesReport, nowMs);
    assertSegmentInvariants(segs, `empty-stages-${status}`);
    if (status === 'completed') {
      assert.equal(segs[0].status, 'done');
    }
  }

  // resolveStageTimeline preserves identical invariants
  const resolved = resolveStageTimeline(makeGo2FailingSnapshot().stages, makeGo2FailingSnapshot(), nowMs);
  assertSegmentInvariants(resolved, 'resolveStageTimeline-go2');
});

// ============================================================================
// 2. resolveRowCompletion & GanttTimeline rendering of donePillHtml
// ============================================================================

test('resolveRowCompletion: requires allStagesDone and handles trailing skipped stages cleanly', () => {
  const nowMs = Date.parse('2026-12-19T17:01:03+08:00');

  // Legacy completed with trailing pending stage -> NOT completed
  const go2 = makeGo2FailingSnapshot();
  const go2Segs = computeStageSegments(go2, nowMs);
  const go2Comp = resolveRowCompletion(go2, go2Segs, nowMs);
  assert.equal(go2Comp.allStagesDone, false);
  assert.equal(go2Comp.isRowCompleted, false);
  assert.equal(go2Comp.completedAtMs, null);

  // Completed with running / blocked / failed stage -> NOT completed
  for (const badStatus of ['running', 'blocked', 'failed']) {
    const rep = {
      reported_at: '2026-12-19T12:00:00+08:00',
      status: 'completed',
      stages: [
        { id: 's1', status: 'done', eta_iso: '2026-12-19T11:00:00+08:00' },
        { id: 's2', status: badStatus },
      ],
    };
    const comp = resolveRowCompletion(rep, computeStageSegments(rep, nowMs), nowMs);
    assert.equal(comp.isRowCompleted, false, `stage status ${badStatus} must block isRowCompleted`);
  }

  // Completed with empty stages -> synthetic done segment -> isRowCompleted true
  const emptyCompleted = {
    reported_at: '2026-12-19T12:10:00+08:00',
    status: 'completed',
    overall_eta_iso: '2026-12-19T12:08:27+08:00',
    stages: [],
  };
  const emptySegs = computeStageSegments(emptyCompleted, nowMs);
  const emptyComp = resolveRowCompletion(emptyCompleted, emptySegs, nowMs);
  assert.equal(emptyComp.allStagesDone, true);
  assert.equal(emptyComp.isRowCompleted, true);
  assert.equal(emptyComp.completedAtMs, Date.parse('2026-12-19T12:08:27+08:00'));

  // Completed with trailing skipped stage -> uses last done stage's eta_iso
  const withSkipped = {
    reported_at: '2026-12-19T14:05:00+08:00',
    status: 'completed',
    overall_eta_iso: null,
    stages: [
      { id: 's1', status: 'done', start_iso: '2026-12-19T08:00:00+08:00', eta_iso: '2026-12-19T10:00:00+08:00' },
      { id: 's2', status: 'done', start_iso: '2026-12-19T10:00:00+08:00', eta_iso: '2026-12-19T13:20:00+08:00' },
      { id: 's3', status: 'skipped', start_iso: null, eta_iso: null },
    ],
  };
  const skippedComp = resolveRowCompletion(withSkipped, computeStageSegments(withSkipped, nowMs), nowMs);
  assert.equal(skippedComp.isRowCompleted, true);
  assert.equal(skippedComp.completedAtMs, Date.parse('2026-12-19T13:20:00+08:00'));

  // Fallback to reported_at when done stage eta_iso and overall_eta_iso are missing or in the future
  const fallbackReported = {
    reported_at: '2026-12-19T14:15:00+08:00',
    status: 'completed',
    overall_eta_iso: '2026-12-19T22:00:00+08:00', // future -> rejected
    stages: [{ id: 's1', status: 'done', eta_iso: null }],
  };
  const fbComp = resolveRowCompletion(fallbackReported, computeStageSegments(fallbackReported, nowMs), nowMs);
  assert.equal(fbComp.isRowCompleted, true);
  assert.equal(fbComp.completedAtMs, Date.parse('2026-12-19T14:15:00+08:00'));

  // Status running or failed even when all stages are done -> NOT completed
  for (const topStatus of ['running', 'failed']) {
    const rep = {
      reported_at: '2026-12-19T12:00:00+08:00',
      status: topStatus,
      stages: [{ id: 's1', status: 'done', eta_iso: '2026-12-19T11:00:00+08:00' }],
    };
    const comp = resolveRowCompletion(rep, computeStageSegments(rep, nowMs), nowMs);
    assert.equal(comp.isRowCompleted, false);
  }
});

// ============================================================================
// 3. isMarkerHandled & computeInterventionMarkers
// ============================================================================

test('isMarkerHandled: prevents stale handled state from silencing newer null-ETA reports', () => {
  const staleHandled = {
    status: 'handled',
    updatedAt: '2026-12-17T16:09:24+08:00',
    forEtaIso: '2026-12-17T08:03:32+08:00',
  };

  // Non-handled states
  assert.equal(isMarkerHandled(null, null, '2026-12-19T12:10:48+08:00'), false);
  assert.equal(isMarkerHandled({ status: 'open', updatedAt: '2026-12-19T15:00:00+08:00' }, null, '2026-12-19T12:10:48+08:00'), false);
  assert.equal(isMarkerHandled({ status: 'snoozed', snoozeUntil: '2026-12-19T20:00:00+08:00' }, null, '2026-12-19T12:10:48+08:00'), false);

  // Exact match / mismatch when both ETAs exist
  assert.equal(isMarkerHandled(staleHandled, '2026-12-17T08:03:32+08:00', '2026-12-19T12:10:48+08:00'), true);
  assert.equal(isMarkerHandled(staleHandled, '2026-12-19T18:00:00+08:00', '2026-12-19T12:10:48+08:00'), false);

  // Core bug: targetEtaIso is null, stale handled from 2 days earlier -> MUST be false
  assert.equal(isMarkerHandled(staleHandled, null, '2026-12-19T12:10:48+08:00'), false);

  // Fresh handled after current report when targetEtaIso is null -> true
  const freshHandled = {
    status: 'handled',
    updatedAt: '2026-12-19T12:15:00+08:00',
    forEtaIso: '2026-12-19T12:10:48+08:00',
  };
  assert.equal(isMarkerHandled(freshHandled, null, '2026-12-19T12:10:48+08:00'), true);

  // 5-second clock skew tolerance around reported_at
  assert.equal(
    isMarkerHandled(
      { status: 'handled', updatedAt: '2026-12-19T12:10:44+08:00', forEtaIso: null },
      null,
      '2026-12-19T12:10:48+08:00'
    ),
    true
  );
  assert.equal(
    isMarkerHandled(
      { status: 'handled', updatedAt: '2026-12-19T12:10:42+08:00', forEtaIso: null },
      null,
      '2026-12-19T12:10:48+08:00'
    ),
    false
  );

  // Missing forEtaIso with stale updatedAt -> false even when targetEtaIso is present
  assert.equal(
    isMarkerHandled(
      { status: 'handled', updatedAt: '2026-12-17T16:09:24+08:00', forEtaIso: null },
      '2026-12-19T18:00:00+08:00',
      '2026-12-19T12:10:48+08:00'
    ),
    false
  );

  // Missing updatedAt -> false when fallback needed
  assert.equal(
    isMarkerHandled({ status: 'handled', updatedAt: null, forEtaIso: null }, null, '2026-12-19T12:10:48+08:00'),
    false
  );

  // Valid updatedAt with no reportedAtIso -> true
  assert.equal(
    isMarkerHandled({ status: 'handled', updatedAt: '2026-12-19T12:15:00+08:00', forEtaIso: null }, null, null),
    true
  );
});

test('computeInterventionMarkers: go2:1.4 & motion_rl stale handled states do NOT falsely mark today/future diamonds as handled', () => {
  const nowMs = Date.parse('2026-12-19T17:01:03+08:00');

  // 1. go2:1.4 with stale 12-17 handled state
  const go2 = makeGo2FailingSnapshot();
  const go2Segs = computeStageSegments(go2, nowMs);
  const go2Markers = computeInterventionMarkers({
    parsed: go2,
    segments: go2Segs,
    interventionState: {
      status: 'handled',
      updatedAt: '2026-12-17T16:09:24+08:00',
      forEtaIso: '2026-12-17T08:03:32+08:00',
    },
    alertLeadMinutes: 60,
    nowMs,
    paneMeta: makePaneMeta('gpu-node-a::go2:1.4', 'Go2 Skill-MoE post12'),
  });
  assert.equal(go2Markers.length, 1);
  assert.equal(go2Markers[0].kind, 'stage');
  assert.equal(go2Markers[0].stageId, 'post12_eval');
  assert.equal(go2Markers[0].isHandled, false);
  assert.equal(go2Markers[0].isUrgent, true);

  // 2. motion_rl:1.1 with stale 12-16 handled state and future stage_3 needs_human_after
  const motionTask = {
    reported_at: '2026-12-19T17:06:36+08:00',
    status: 'running',
    overall_eta_iso: null,
    human_intervention: {
      needed: false,
      urgency: 'none',
      eta_iso: null,
      stage_id: 'stage_2a',
      reason: 'Swarm worker 自动推进中',
    },
    stages: [
      { id: 'stage_2a', name: 'Stage 2A', status: 'running', start_iso: '2026-12-19T14:56:18+08:00', needs_human_after: false },
      { id: 'stage_3', name: 'Stage 3', status: 'pending', start_iso: null, eta_iso: null, needs_human_after: true },
    ],
  };
  const motionSegs = computeStageSegments(motionTask, nowMs);
  const motionMarkers = computeInterventionMarkers({
    parsed: motionTask,
    segments: motionSegs,
    interventionState: {
      status: 'handled',
      updatedAt: '2026-12-16T19:06:47+08:00',
      forEtaIso: '2026-12-17T00:30:00+08:00',
    },
    alertLeadMinutes: 60,
    nowMs,
    paneMeta: makePaneMeta('gpu-node-c::motion_rl:1.1', 'MotionRL'),
  });
  assert.equal(motionMarkers.length, 1);
  assert.equal(motionMarkers[0].stageId, 'stage_3');
  assert.equal(motionMarkers[0].isHandled, false);
  assert.equal(motionMarkers[0].isUrgent, false);

  // 3. Primary marker with hi.needed: true & hi.eta_iso: null:
  //    stale 12-17 handled state must NOT silence it; fresh 12-19 handled state DOES mark it handled
  const primaryNullEta = {
    reported_at: '2026-12-19T12:10:48+08:00',
    status: 'waiting_human',
    human_intervention: {
      needed: true,
      urgency: 'now',
      eta_iso: null,
      stage_id: 's1',
      reason: '需人工确认下一阶段',
    },
    stages: [
      { id: 's1', name: 'Stage 1', status: 'done', start_iso: '2026-12-19T08:00:00+08:00', eta_iso: '2026-12-19T12:08:00+08:00', needs_human_after: true },
    ],
  };
  const pNullSegs = computeStageSegments(primaryNullEta, nowMs);
  const pNullStale = computeInterventionMarkers({
    parsed: primaryNullEta,
    segments: pNullSegs,
    interventionState: {
      status: 'handled',
      updatedAt: '2026-12-17T16:09:24+08:00',
      forEtaIso: '2026-12-17T08:03:32+08:00',
    },
    alertLeadMinutes: 60,
    nowMs,
    paneMeta: makePaneMeta(),
  });
  assert.equal(pNullStale.length, 1);
  assert.equal(pNullStale[0].kind, 'primary');
  assert.equal(pNullStale[0].isHandled, false);
  assert.equal(pNullStale[0].isUrgent, true);

  const pNullFresh = computeInterventionMarkers({
    parsed: primaryNullEta,
    segments: pNullSegs,
    interventionState: {
      status: 'handled',
      updatedAt: '2026-12-19T12:15:00+08:00',
      forEtaIso: '2026-12-19T12:08:00+08:00',
    },
    alertLeadMinutes: 60,
    nowMs,
    paneMeta: makePaneMeta(),
  });
  assert.equal(pNullFresh.length, 1);
  assert.equal(pNullFresh[0].isHandled, true);
  assert.equal(pNullFresh[0].isUrgent, false);
});

test('computeInterventionMarkers: per-marker handled accuracy, done-stage gates, skipped stages & snooze', () => {
  const nowMs = Date.parse('2026-12-19T17:01:03+08:00');

  // Primary handled on stage 1 must NOT prematurely mark later pending stage 2 (null eta_iso or different eta_iso) as handled
  const multiGate = {
    reported_at: '2026-12-19T16:00:00+08:00',
    status: 'waiting_human',
    human_intervention: {
      needed: true,
      urgency: 'now',
      eta_iso: '2026-12-19T16:00:00+08:00',
      stage_id: 's1',
      reason: '需人工审阅 S1 结果',
    },
    stages: [
      { id: 's1', name: 'Stage 1', status: 'done', start_iso: '2026-12-19T12:00:00+08:00', eta_iso: '2026-12-19T16:00:00+08:00', needs_human_after: true },
      { id: 's2', name: 'Stage 2', status: 'pending', start_iso: null, eta_iso: null, duration_hours: 3, needs_human_after: true },
      { id: 's3', name: 'Stage 3', status: 'pending', start_iso: null, eta_iso: '2026-12-20T02:00:00+08:00', needs_human_after: true },
    ],
  };
  const multiSegs = computeStageSegments(multiGate, nowMs);
  const multiMarkers = computeInterventionMarkers({
    parsed: multiGate,
    segments: multiSegs,
    interventionState: {
      status: 'handled',
      updatedAt: '2026-12-19T16:10:00+08:00',
      forEtaIso: '2026-12-19T16:00:00+08:00',
    },
    alertLeadMinutes: 60,
    nowMs,
    paneMeta: makePaneMeta('gpu-node-b::g1:1.2', 'Multi Gate'),
  });
  assert.equal(multiMarkers.length, 3);
  assert.equal(multiMarkers[0].kind, 'primary');
  assert.equal(multiMarkers[0].stageId, 's1');
  assert.equal(multiMarkers[0].isHandled, true);
  assert.equal(multiMarkers[1].stageId, 's2');
  assert.equal(multiMarkers[1].isHandled, false);
  assert.equal(multiMarkers[2].stageId, 's3');
  assert.equal(multiMarkers[2].isHandled, false);

  // Done stage with needs_human_after:
  // (a) later stage already running -> gate passed (isHandled: true)
  const passedGate = {
    reported_at: '2026-12-19T16:30:00+08:00',
    status: 'running',
    human_intervention: { needed: false, urgency: 'none', eta_iso: null },
    stages: [
      { id: 's1', name: 'Stage 1', status: 'done', start_iso: '2026-12-19T10:00:00+08:00', eta_iso: '2026-12-19T14:00:00+08:00', needs_human_after: true },
      { id: 's2', name: 'Stage 2', status: 'running', start_iso: '2026-12-19T14:05:00+08:00', eta_iso: '2026-12-19T22:00:00+08:00', needs_human_after: false },
    ],
  };
  const passedMarkers = computeInterventionMarkers({
    parsed: passedGate,
    segments: computeStageSegments(passedGate, nowMs),
    interventionState: null,
    alertLeadMinutes: 60,
    nowMs,
    paneMeta: makePaneMeta(),
  });
  assert.equal(passedMarkers.length, 1);
  assert.equal(passedMarkers[0].stageId, 's1');
  assert.equal(passedMarkers[0].isHandled, true);
  assert.equal(passedMarkers[0].isUrgent, false);

  // (b) done stage waiting for human with NO later stage started yet (even if hi.needed === false) -> NOT falsely handled!
  const unpassedGate = {
    reported_at: '2026-12-19T16:30:00+08:00',
    status: 'waiting_human',
    human_intervention: { needed: false, urgency: 'none', eta_iso: null },
    stages: [
      { id: 's1', name: 'Stage 1', status: 'done', start_iso: '2026-12-19T10:00:00+08:00', eta_iso: '2026-12-19T16:25:00+08:00', needs_human_after: true },
      { id: 's2', name: 'Stage 2', status: 'pending', start_iso: null, eta_iso: null, needs_human_after: false },
    ],
  };
  const unpassedMarkers = computeInterventionMarkers({
    parsed: unpassedGate,
    segments: computeStageSegments(unpassedGate, nowMs),
    interventionState: null,
    alertLeadMinutes: 60,
    nowMs,
    paneMeta: makePaneMeta(),
  });
  assert.equal(unpassedMarkers.length, 1);
  assert.equal(unpassedMarkers[0].stageId, 's1');
  assert.equal(unpassedMarkers[0].isHandled, false);
  assert.equal(unpassedMarkers[0].isUrgent, true);

  // (c) skipped stage with needs_human_after emits NO marker
  const skippedGate = {
    reported_at: '2026-12-19T16:30:00+08:00',
    status: 'completed',
    human_intervention: { needed: false, urgency: 'none', eta_iso: null },
    stages: [
      { id: 's1', name: 'Stage 1', status: 'done', start_iso: '2026-12-19T10:00:00+08:00', eta_iso: '2026-12-19T14:00:00+08:00', needs_human_after: false },
      { id: 's2', name: 'Skipped Eval', status: 'skipped', needs_human_after: true },
    ],
  };
  const skippedMarkers = computeInterventionMarkers({
    parsed: skippedGate,
    segments: computeStageSegments(skippedGate, nowMs),
    interventionState: null,
    alertLeadMinutes: 60,
    nowMs,
    paneMeta: makePaneMeta(),
  });
  assert.equal(skippedMarkers.length, 0);

  // (d) snoozed intervention suppresses urgency on stage-level marker
  const snoozedMarkers = computeInterventionMarkers({
    parsed: makeGo2FailingSnapshot(),
    segments: computeStageSegments(makeGo2FailingSnapshot(), nowMs),
    interventionState: {
      status: 'snoozed',
      snoozeUntil: '2026-12-19T18:30:00+08:00',
    },
    alertLeadMinutes: 60,
    nowMs,
    paneMeta: makePaneMeta(),
  });
  assert.equal(snoozedMarkers.length, 1);
  assert.equal(snoozedMarkers[0].isSnoozed, true);
  assert.equal(snoozedMarkers[0].isUrgent, false);
  assert.equal(snoozedMarkers[0].isHandled, false);
});

// ============================================================================
// 4. GanttTimeline.render integration test (DOM-free stub)
// ============================================================================

test('GanttTimeline.render: go2:1.4 renders wide pending bar, non-handled urgent diamond, and NO done pill; completed+skipped renders done pill with last done clock', () => {
  const nowMs = Date.parse('2026-12-19T17:01:03+08:00');
  const { mountEl, tooltipEl } = createFakeGanttDom();
  const gantt = new GanttTimeline(mountEl, tooltipEl);

  const completedWithSkipped = {
    reported_at: '2026-12-19T14:05:00+08:00',
    task_name: 'G1 Completed + Skipped',
    status: 'completed',
    overall_eta_iso: null,
    gpu_indices: [1],
    summary: '训练已完成，可选导出已跳过',
    human_intervention: { needed: false, urgency: 'none', eta_iso: null },
    stages: [
      {
        id: 's1',
        name: '主训练',
        status: 'done',
        start_iso: '2026-12-19T08:00:00+08:00',
        eta_iso: '2026-12-19T13:20:00+08:00',
      },
      {
        id: 's2',
        name: '可选导出',
        status: 'skipped',
        start_iso: null,
        eta_iso: null,
      },
    ],
  };

  const state = {
    config: {
      servers: [{ host: 'gpu-node-a' }],
      pinnedPanes: [
        { paneKey: 'gpu-node-a::go2:1.4', host: 'gpu-node-a', target: 'go2:1.4', label: 'Go2' },
        { paneKey: 'gpu-node-a::g1:1.9', host: 'gpu-node-a', target: 'g1:1.9', label: 'G1 Done' },
      ],
      alertLeadMinutes: 60,
    },
    reports: {
      'gpu-node-a::go2:1.4': { ok: true, parsed: makeGo2FailingSnapshot() },
      'gpu-node-a::g1:1.9': { ok: true, parsed: completedWithSkipped },
    },
    interventionStates: {
      'gpu-node-a::go2:1.4': {
        status: 'handled',
        updatedAt: '2026-12-17T16:09:24+08:00',
        forEtaIso: '2026-12-17T08:03:32+08:00',
      },
    },
    queryStatus: {},
    telemetry: {},
    alerts: [],
  };

  const prevLang = getLang();
  try {
    setLang('zh-CN');
    gantt.render(state, nowMs);

    const html = mountEl.innerHTML;

    // Under CUDA ascending sort (#213), g1:1.9 (GPU 1) renders before go2:1.4 (GPU 7)
    const g1LaneIdx = html.indexOf('data-pane-key="gpu-node-a::g1:1.9">');
    const go2LaneIdx = html.indexOf('data-pane-key="gpu-node-a::go2:1.4">');
    assert.ok(g1LaneIdx > 0, 'expected g1:1.9 lane in rendered HTML');
    assert.ok(go2LaneIdx > 0, 'expected go2:1.4 lane in rendered HTML');
    assert.ok(g1LaneIdx < go2LaneIdx, 'expected g1:1.9 (GPU 1) lane before go2:1.4 (GPU 7) under CUDA ascending sort');

    // Extract each lane cleanly up to the next lane or end of lanes container
    const extractLane = (src, key) => {
      const start = src.indexOf(`data-pane-key="${key}">`);
      if (start < 0) return null;
      const afterStart = src.slice(start);
      const nextLane = afterStart.indexOf('<div class="gantt-lane', 1);
      return nextLane > 0 ? afterStart.slice(0, nextLane) : afterStart;
    };
    const go2Lane = extractLane(html, 'gpu-node-a::go2:1.4');
    const g1Lane = extractLane(html, 'gpu-node-a::g1:1.9');
    assert.ok(go2Lane, 'expected go2:1.4 lane in rendered HTML');

    // Must NOT show ✓ 已完成 pill on pending bar
    assert.ok(!go2Lane.includes('data-gantt-done-pill'), 'go2:1.4 must not render done pill');

    // Pending bar width must be > 24px (2.5h * 46px/h = 115px)
    const pendingBarMatch = go2Lane.match(
      /class="gantt-bar gantt-bar-pending"[\s\S]*?style="left:[\d.]+px;width:([\d.]+)px"/
    );
    assert.ok(pendingBarMatch, 'expected pending bar in go2:1.4 lane');
    assert.ok(
      Number(pendingBarMatch[1]) >= 100,
      `expected pending bar width >= 100px, got ${pendingBarMatch[1]}px`
    );

    // Diamond on go2:1.4 must be urgent and NOT handled
    const diamondMatch = go2Lane.match(/class="(gantt-diamond[^"]*)"/);
    assert.ok(diamondMatch, 'expected diamond in go2:1.4 lane');
    assert.ok(diamondMatch[1].includes('is-urgent'), `expected is-urgent on diamond, got ${diamondMatch[1]}`);
    assert.ok(!diamondMatch[1].includes('is-handled'), `expected NOT is-handled on diamond, got ${diamondMatch[1]}`);

    // Extract g1:1.9 lane HTML (completed + trailing skipped) -> MUST show ✓ 已完成 pill with last done stage clock
    const expectedDoneClock = formatClockHm(Date.parse('2026-12-19T13:20:00+08:00'));
    assert.ok(g1Lane, 'expected g1:1.9 lane in rendered HTML');
    assert.ok(g1Lane.includes('data-gantt-done-pill="1"'), 'g1:1.9 must render done pill');
    assert.ok(g1Lane.includes('已完成'), 'g1:1.9 done pill must include 已完成 in zh-CN');
    assert.ok(g1Lane.includes(expectedDoneClock), `g1:1.9 done pill must show last done stage clock ${expectedDoneClock}`);

    // Verify English rendering switches Gantt rail headers and done pill cleanly
    setLang('en');
    gantt.render(state, nowMs);
    const enHtml = mountEl.innerHTML;
    const enG1Lane = extractLane(enHtml, 'gpu-node-a::g1:1.9');
    assert.ok(enHtml.includes('Tasks (2)'), 'expected English rail header "Tasks (2)"');
    assert.ok(enHtml.includes('Host / Pane / CUDA'), 'expected English desktop rail subheader');
    assert.ok(enG1Lane.includes('data-gantt-done-pill="1"'), 'g1:1.9 must render done pill in en');
    assert.ok(enG1Lane.includes('>Done<'), 'g1:1.9 done pill must render English "Done"');
    assert.ok(!enG1Lane.includes('已完成'), 'g1:1.9 done pill must not leak Chinese in en');
  } finally {
    setLang(prevLang);
  }
});
