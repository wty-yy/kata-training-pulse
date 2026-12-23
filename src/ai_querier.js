// Hybrid AI Query engine for remote GPU training supervision panes:
//   1. queryPaneLive: safe self-verifying tmux bracketed-paste injection + agy transcript / pane polling.
//   2. queryPaneReadOnly: zero-keystroke SSH snapshot + local headless `agy --print --json-schema` + deterministic heuristic fallback.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  formatLocalIso,
  parseAiReport,
  REPORT_JSON_SCHEMA,
  SENTINEL_END,
  SENTINEL_START,
} from './schema.js';
import {
  analyzePaneOutput,
  splitAgyScreenRegions,
  sshExec,
  stripAnsi,
} from './ssh_collector.js';

const DEFAULT_LIVE_TIMEOUT_MS = 180_000;
const DEFAULT_READONLY_TIMEOUT_MS = 120_000;
const LIVE_POLL_INTERVAL_MS = 2500;
const DEFAULT_READONLY_MODEL = process.env.AGY_READONLY_MODEL || 'gemini-4-hydrogen-low';
const MAX_LOCAL_AGY_CONCURRENCY = Math.max(1, Number(process.env.AGY_READONLY_CONCURRENCY) || 6);

// Lightweight FIFO async semaphore preventing local `agy --print` contention across parallel hosts
let localAgyActive = 0;
const localAgyWaiters = [];

function acquireLocalAgySlot() {
  if (localAgyActive < MAX_LOCAL_AGY_CONCURRENCY) {
    localAgyActive += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    localAgyWaiters.push(() => {
      localAgyActive += 1;
      resolve();
    });
  });
}

function releaseLocalAgySlot() {
  localAgyActive = Math.max(0, localAgyActive - 1);
  if (localAgyWaiters.length > 0 && localAgyActive < MAX_LOCAL_AGY_CONCURRENCY) {
    const next = localAgyWaiters.shift();
    next?.();
  }
}

export function getLocalAgyQueueStats() {
  return {
    active: localAgyActive,
    queued: localAgyWaiters.length,
    limit: MAX_LOCAL_AGY_CONCURRENCY,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatShortEtaLabel(etaIso) {
  if (!etaIso) return '';
  const ms = Date.parse(etaIso);
  if (Number.isNaN(ms)) return String(etaIso).slice(0, 16);
  const d = new Date(ms);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const targetStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((targetStart - todayStart) / 86_400_000);
  if (dayDiff === 0) return `今天 ${hhmm}`;
  if (dayDiff === 1) return `明天 ${hhmm}`;
  if (dayDiff === 2) return `后天 ${hhmm}`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
}

function extractSiblingHighlight(snippet) {
  const text = String(snippet || '');
  const parts = [];
  const iterMatches = [...text.matchAll(/(?:Learning\s+iteration|iter(?:ation)?|step|epoch)\s*[:=#]?\s*(\d+)\s*\/\s*(\d+)/gi)];
  if (iterMatches.length > 0) {
    const m = iterMatches[iterMatches.length - 1];
    parts.push(`iter ${m[1]}/${m[2]}`);
  }
  const speedMatches = [...text.matchAll(/(?:Iteration\s+time:\s*(\d+(?:\.\d+)?)s|(\d+(?:\.\d+)?)\s*s\/(?:iter|u))/gi)];
  if (speedMatches.length > 0) {
    const m = speedMatches[speedMatches.length - 1];
    parts.push(m[1] ? `${m[1]}s/iter` : `${m[2]}s/iter`);
  }
  const etaMatches = [...text.matchAll(/\bETA\s*:\s*(\d{1,3}:\d{2}:\d{2})/gi)];
  if (etaMatches.length > 0) {
    parts.push(`ETA ${etaMatches[etaMatches.length - 1][1]}`);
  }
  return parts.length > 0 ? parts.join(', ') : '活跃输出';
}

/**
 * Build concise, bounded (<=160 chars per item) evidence bullets for the Shadow Fork `ssh_harvest` trace step.
 * Exported as a pure function for unit testing.
 */
export function buildHarvestTraceItems({
  target = '',
  paneCapture = '',
  conversationId = null,
  transcriptTurns = 0,
  swarmPlan = null,
  swarmPosts = [],
  siblingPanes = [],
  artifactFiles = [],
  gpuContext = [],
} = {}) {
  const items = [];
  const clip = (s) => (s.length > 160 ? `${s.slice(0, 157)}...` : s);

  const nonEmptyLines = stripAnsi(paneCapture)
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0).length;
  items.push(clip(`主窗格 ${target || 'pane'} (${nonEmptyLines} 行非空输出)`));

  if (conversationId) {
    items.push(clip(`conversationId: ${String(conversationId).slice(0, 8)}... (${transcriptTurns} 条对话记录)`));
  } else if (transcriptTurns > 0) {
    items.push(clip(`对话记录: ${transcriptTurns} 条`));
  }

  if (swarmPlan || (Array.isArray(swarmPosts) && swarmPosts.length > 0)) {
    const planTitle = swarmPlan
      ? String(swarmPlan).split('\n')[0].replace(/^Goal:\s*/i, '').slice(0, 48)
      : '';
    const postCount = Array.isArray(swarmPosts) ? swarmPosts.length : 0;
    const suffix = postCount > 0 ? ` (${postCount} 条帖子)` : '';
    items.push(clip(`Swarm: ${planTitle || 'board.jsonl'}${suffix}`));
  }

  if (Array.isArray(siblingPanes) && siblingPanes.length > 0) {
    const sibSummary = siblingPanes
      .slice(0, 4)
      .map((s) => `${s.target} (${extractSiblingHighlight(s.snippet)})`)
      .join(', ');
    items.push(clip(`训练终端: ${sibSummary}`));
  }

  if (Array.isArray(artifactFiles) && artifactFiles.length > 0) {
    items.push(clip(`Brain 文档: ${artifactFiles.slice(0, 3).join(', ')}`));
  }

  if (Array.isArray(gpuContext) && gpuContext.length > 0) {
    const activeGpus = gpuContext.filter((g) => Number(g.utilPct) >= 5 || Number(g.memUsedMiB) >= 1500);
    const show = (activeGpus.length > 0 ? activeGpus : gpuContext).slice(0, 4);
    const gpuStr = show
      .map((g) => {
        const vramG = Number.isFinite(Number(g.memUsedMiB)) ? `${(Number(g.memUsedMiB) / 1024).toFixed(1)}G` : '?';
        return `CUDA ${g.index} · ${g.utilPct ?? 0}% · ${vramG}`;
      })
      .join(', ');
    items.push(clip(`GPU (${gpuContext.length} 卡): ${gpuStr}`));
  }

  return items;
}

/**
 * Structured step-by-step trace tracker emitting `{ step, trace }` via `onProgress`.
 */
function createTraceTracker(onProgress) {
  const steps = [];
  const startedAtMap = new Map();

  const snapshot = () => steps.map((s) => ({
    ...s,
    ...(Array.isArray(s.items) ? { items: [...s.items] } : {}),
  }));

  const emit = (stepText) => {
    try {
      onProgress?.({
        step: String(stepText || ''),
        trace: snapshot(),
      });
    } catch {
      // Ignore callback errors
    }
  };

  const upsert = (id, { title, status = 'running', detail, items, durationMs } = {}) => {
    const now = Date.now();
    const at = formatLocalIso(new Date(now));
    const idx = steps.findIndex((s) => s.id === id);
    if (idx === -1) {
      startedAtMap.set(id, now);
      const entry = {
        id,
        title: title || id,
        status,
        at,
        detail: String(detail || ''),
      };
      if (typeof durationMs === 'number') {
        entry.durationMs = Math.max(0, Math.round(durationMs));
      }
      if (Array.isArray(items) && items.length > 0) {
        entry.items = items.map((x) => String(x || '').slice(0, 160)).filter(Boolean);
      }
      steps.push(entry);
    } else {
      const prev = steps[idx];
      const computedDur = typeof durationMs === 'number'
        ? Math.max(0, Math.round(durationMs))
        : (status !== 'running' && startedAtMap.has(id)
          ? Math.max(0, now - startedAtMap.get(id))
          : prev.durationMs);
      const next = {
        ...prev,
        ...(title ? { title } : {}),
        status: status || prev.status,
        at,
        detail: detail !== undefined ? String(detail) : prev.detail,
      };
      if (typeof computedDur === 'number') {
        next.durationMs = computedDur;
      }
      if (Array.isArray(items)) {
        next.items = items.map((x) => String(x || '').slice(0, 160)).filter(Boolean);
      }
      steps[idx] = next;
    }
  };

  return {
    start(id, title, detail, stepText = detail || title, items) {
      upsert(id, { title, status: 'running', detail, items });
      emit(stepText);
    },
    update(id, detail, stepText = detail, items) {
      upsert(id, { status: 'running', detail, items });
      emit(stepText);
    },
    finish(id, { status = 'done', detail, items, durationMs, stepText } = {}) {
      upsert(id, { status, detail, items, durationMs });
      if (stepText) emit(stepText);
    },
    getTrace: snapshot,
  };
}

function buildWrapTolerantRegex(literal, flags = 'g') {
  const parts = Array.from(literal).map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(parts.join('(?:\\s|\\r?\\n|[│┃|])*'), flags);
}

const SENTINEL_END_WRAP_RE = buildWrapTolerantRegex(SENTINEL_END, 'g');
const SENTINEL_START_WRAP_RE = buildWrapTolerantRegex(SENTINEL_START, 'g');

/**
 * Collapse a multi-line prompt template into a clean single line with zero embedded newlines or control chars.
 */
export function collapsePromptSingleLine(promptText) {
  return String(promptText ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Build a short unique request tag `[req:<6hex>]`.
 */
export function makeRequestTag(reqId = crypto.randomBytes(3).toString('hex')) {
  const clean = String(reqId).replace(/[^0-9a-fA-F]/g, '').toLowerCase().slice(0, 12)
    || crypto.randomBytes(3).toString('hex');
  return `[req:${clean}]`;
}

/**
 * Collapse prompt to a single line and append `[req:<6hex>]` at the very end so:
 *  - cursor stays on the tag inside TUI input boxes for self-verification,
 *  - transcript/pane polling can locate the exact user turn and slice strictly AFTER the prompt's own sentinel examples.
 */
export function buildTaggedSingleLinePrompt(promptText, reqId) {
  const tag = makeRequestTag(reqId);
  const single = collapsePromptSingleLine(promptText);
  if (!single) {
    return { prompt: tag, reqTag: tag };
  }
  if (single.includes(tag)) {
    return { prompt: single, reqTag: tag };
  }
  return {
    prompt: `${single} ${tag}`,
    reqTag: tag,
  };
}

/**
 * Find the last occurrence of `reqTag` (tolerant of terminal line wrapping) and return everything strictly after it.
 */
export function extractAfterReqTag(captureText, reqTag) {
  const cleaned = stripAnsi(captureText).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!reqTag) return null;
  const re = buildWrapTolerantRegex(reqTag, 'g');
  let lastEnd = -1;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    lastEnd = m.index + m[0].length;
  }
  if (lastEnd === -1) return null;
  return cleaned.slice(lastEnd);
}

/**
 * Strip bottom TUI chrome (input box, Swarm/timer badges, status line) from pane-captured reply text.
 */
function stripTrailingTuiChrome(text, agentType) {
  const cleaned = stripAnsi(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (agentType === 'agy') {
    const regions = splitAgyScreenRegions(cleaned);
    if (regions.hasPromptBox) {
      return regions.contentLines.join('\n').trim();
    }
  }
  const lines = cleaned.split('\n');
  // Trim codex / opencode / claude / gemini bottom prompt bars if present at tail
  let end = lines.length;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 8); i -= 1) {
    const t = lines[i].trim();
    if (
      /^›\s*(?:Ask Codex|$)/i.test(t) ||
      /^\?\s*for shortcuts/i.test(t) ||
      /^--\s*INSERT\s*--/i.test(t) ||
      /ctrl\+p\s+commands/i.test(t) ||
      /^╰─+╯$/.test(t) ||
      /^╭─+╮$/.test(t) ||
      /^╹▀+$/.test(t)
    ) {
      end = i;
    }
  }
  return lines.slice(0, end).join('\n').trim();
}

/**
 * Scan newly appended `agy` transcript entries to match our tagged user request and extract the final assistant reply.
 * Exported as a pure function for unit testing.
 *
 * @param {Array<object>} entries - Parsed JSONL entries from transcript.jsonl (with truncated content already hydrated from transcript_full.jsonl)
 * @param {string} reqTag - e.g. `[req:a1b2c3]`
 * @returns {{ foundUser: boolean, userStepIndex: number|null, hasSentinel: boolean, readyCandidate: string|null, lastToolName: string|null, latestStepIndex: number|null, entryCountAfterUser: number }}
 */
export function extractLatestTranscriptReply(entries, reqTag) {
  const list = Array.isArray(entries) ? entries : [];
  const bareTag = String(reqTag || '').replace(/^\[|\]$/g, '');
  let foundUser = false;
  let userStepIndex = null;
  let userArrayIdx = -1;

  // Locate the LAST user message containing our reqTag
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const e = list[i];
    if (!e || typeof e !== 'object') continue;
    const src = String(e.source || '').toUpperCase();
    const typ = String(e.type || '').toUpperCase();
    const content = typeof e.content === 'string' ? e.content : '';
    const isUser = src === 'USER_EXPLICIT' || src === 'USER' || typ === 'USER_INPUT';
    if (isUser && (content.includes(reqTag) || (bareTag && content.includes(bareTag)))) {
      foundUser = true;
      userStepIndex = typeof e.step_index === 'number' ? e.step_index : null;
      userArrayIdx = i;
      break;
    }
  }

  if (!foundUser) {
    return {
      foundUser: false,
      userStepIndex: null,
      hasSentinel: false,
      readyCandidate: null,
      lastToolName: null,
      latestStepIndex: list.length > 0 && typeof list[list.length - 1]?.step_index === 'number'
        ? list[list.length - 1].step_index
        : null,
      entryCountAfterUser: 0,
    };
  }

  let hasSentinel = false;
  let sentinelReply = null;
  let finalTextReply = null;
  let lastToolName = null;
  let latestStepIndex = userStepIndex;
  let entryCountAfterUser = 0;

  for (let i = userArrayIdx + 1; i < list.length; i += 1) {
    const e = list[i];
    if (!e || typeof e !== 'object') continue;
    if (typeof e.step_index === 'number') {
      if (userStepIndex !== null && e.step_index <= userStepIndex) continue;
      latestStepIndex = Math.max(latestStepIndex ?? -1, e.step_index);
    }
    entryCountAfterUser += 1;

    const src = String(e.source || '').toUpperCase();
    const typ = String(e.type || '').toUpperCase();
    const status = String(e.status || '').toUpperCase();
    const content = typeof e.content === 'string' ? e.content : '';
    const toolCalls = Array.isArray(e.tool_calls) ? e.tool_calls : [];

    if (toolCalls.length > 0) {
      const lastCall = toolCalls[toolCalls.length - 1];
      if (lastCall?.name) lastToolName = String(lastCall.name);
    }

    if (src === 'MODEL' && typ === 'PLANNER_RESPONSE' && content.trim()) {
      if (content.includes(SENTINEL_END) || (content.includes(SENTINEL_START) && content.includes('}'))) {
        hasSentinel = true;
        sentinelReply = content;
      } else if (toolCalls.length === 0 && (!status || status === 'DONE')) {
        finalTextReply = content;
      }
    }
  }

  return {
    foundUser: true,
    userStepIndex,
    hasSentinel,
    readyCandidate: hasSentinel ? sentinelReply : finalTextReply,
    lastToolName,
    latestStepIndex,
    entryCountAfterUser,
  };
}

/**
 * Pre-flight remote disk headroom check for live TUI injection.
 * Blocks live injection if free space < minAvailGiB (default 5 GiB) or usedPct >= maxUsedPct (default 98%)
 * to prevent agy/agent write crashes on ENOSPC.
 * Exported as a pure function for unit testing.
 */
export function checkRemoteDiskSafety(diskInfo, { minAvailGiB = 5, maxUsedPct = 98 } = {}) {
  if (!diskInfo || typeof diskInfo !== 'object') {
    return { ok: true, error: null, diskInfo: null };
  }
  const availGiB = Number(diskInfo.availGiB);
  const usedPct = Number(diskInfo.usedPct);
  const mount = String(diskInfo.mount || diskInfo.path || '$HOME');

  const lowAvail = Number.isFinite(availGiB) && availGiB < minAvailGiB;
  const highPct = Number.isFinite(usedPct) && usedPct >= maxUsedPct;

  if (lowAvail || highPct) {
    const availText = Number.isFinite(availGiB) ? `${availGiB} GiB` : '? GiB';
    const pctText = Number.isFinite(usedPct) ? `${usedPct}%` : '?%';
    return {
      ok: false,
      error: `远端磁盘空间不足 (${mount}: 剩余 ${availText}, 已用 ${pctText})，已拦截实盘注入以避免 agy 写盘崩溃，请改用「只读解析」`,
      diskInfo,
    };
  }

  return { ok: true, error: null, diskInfo };
}

/**
 * Helper to parse the last JSON line from remote Python stdout (tolerant of login banners).
 */
function parseRemoteJsonStdout(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) throw new Error('Empty JSON output from remote script');
  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        return JSON.parse(line);
      } catch {
        // try earlier lines
      }
    }
  }
  return JSON.parse(raw);
}

/**
 * Build remote Python script that locates a target tmux pane, resolves any live agy presence-lock
 * conversationId + appDataDir + transcript paths + byte baselines, and captures baseline screen.
 */
function buildBaselineScript({ target, tmuxPaneId, conversationId, appDataDir }) {
  const cfgB64 = Buffer.from(JSON.stringify({
    target: target || '',
    tmuxPaneId: tmuxPaneId || '',
    conversationId: conversationId || '',
    appDataDir: appDataDir || '',
  }), 'utf8').toString('base64');

  return `
python3 - <<'PYEOF'
import base64, glob, json, os, re, subprocess

cfg = json.loads(base64.b64decode("${cfgB64}").decode("utf-8"))

def run_cmd(args, timeout=6):
    try:
        p = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout, p.stderr
    except Exception as e:
        return -1, "", str(e)

rc, out, err = run_cmd([
    "tmux", "list-panes", "-a", "-F",
    "#{pane_id}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_pid}\t#{pane_current_command}\t#{pane_title}\t#{pane_current_path}"
])
if rc != 0:
    print(json.dumps({"found": False, "error": f"tmux list-panes failed: {err.strip() or out.strip()}"}))
    raise SystemExit(0)

matched = None
by_target = None
for line in out.splitlines():
    cols = line.split("\t")
    if len(cols) < 8:
        continue
    pid_s, sess, widx, pidx, ppid_s, cmd, title, cwd = cols[:8]
    tgt = f"{sess}:{widx}.{pidx}"
    info = {
        "tmuxPaneId": pid_s,
        "target": tgt,
        "session": sess,
        "panePid": int(ppid_s) if ppid_s.isdigit() else None,
        "currentCommand": cmd,
        "title": title,
        "cwd": cwd,
    }
    if cfg["tmuxPaneId"] and pid_s == cfg["tmuxPaneId"]:
        matched = info
        break
    if cfg["target"] and tgt == cfg["target"]:
        by_target = info

pane = matched or by_target
if not pane:
    print(json.dumps({"found": False, "error": f"Pane not found: {cfg['tmuxPaneId'] or cfg['target']}"}))
    raise SystemExit(0)

# Resolve agy conversationId & appDataDir via /proc/<desc>/fd presence lock (handles multi-home agy2!)
conv_id = cfg["conversationId"] or None
app_dir = cfg["appDataDir"] or None

children_map = {}
try:
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        p = int(entry)
        try:
            with open(f"/proc/{p}/stat", "r", errors="ignore") as f:
                s = f.read()
            rp = s.rfind(")")
            if rp != -1:
                fields = s[rp + 2:].split()
                if len(fields) >= 2:
                    children_map.setdefault(int(fields[1]), []).append(p)
        except Exception:
            continue
except Exception:
    pass

PRESENCE_RE = re.compile(r"^(.*)/presence/([0-9a-fA-F]{8}-[0-9a-fA-F-]{27,})\\.lock$")
CONV_ARG_RE = re.compile(r"(?:--conversation|--resume|-r)(?:=|\\s+)([0-9a-fA-F]{8}-[0-9a-fA-F-]{27,})")

if pane["panePid"] is not None:
    stack = [pane["panePid"]]
    seen = set()
    while stack and len(seen) < 256:
        cur = stack.pop()
        if cur in seen:
            continue
        seen.add(cur)
        for ch in children_map.get(cur, ()):
            if ch not in seen:
                stack.append(ch)
        try:
            cmdline = open(f"/proc/{cur}/cmdline", "rb").read().replace(b"\\x00", b" ").decode("utf-8", "ignore").strip()
        except Exception:
            cmdline = ""
        base_tok = os.path.basename(cmdline.split()[0]) if cmdline else ""
        is_agy = (
            base_tok == "agy"
            or re.match(r"^agy\\d+$", base_tok) is not None
            or pane["currentCommand"].lower() == "agy"
        )
        if is_agy:
            try:
                for fd in os.listdir(f"/proc/{cur}/fd"):
                    try:
                        link = os.readlink(f"/proc/{cur}/fd/{fd}")
                        m = PRESENCE_RE.match(link)
                        if m:
                            app_dir = m.group(1)
                            conv_id = m.group(2)
                            break
                    except Exception:
                        continue
            except Exception:
                pass
            if not app_dir:
                try:
                    env_raw = open(f"/proc/{cur}/environ", "rb").read()
                    for part in env_raw.split(b"\\x00"):
                        if part.startswith(b"ANTIGRAVITY_APP_DATA_DIR="):
                            app_dir = part.split(b"=", 1)[1].decode("utf-8", "ignore")
                            break
                        if part.startswith(b"HOME="):
                            h = part.split(b"=", 1)[1].decode("utf-8", "ignore")
                            cand = os.path.join(h, ".gemini", "antigravity-cli")
                            if os.path.isdir(cand):
                                app_dir = cand
                except Exception:
                    pass
        if not conv_id and cmdline:
            mc = CONV_ARG_RE.search(cmdline)
            if mc:
                conv_id = mc.group(1)

if not conv_id and pane["title"]:
    mt = CONV_ARG_RE.search(pane["title"])
    if mt:
        conv_id = mt.group(1)

# Locate transcript.jsonl and transcript_full.jsonl across default + multi-profile dirs
transcript_path = None
transcript_full_path = None
if conv_id:
    candidates = []
    if app_dir:
        candidates.append(app_dir)
    candidates.append(os.path.expanduser("~/.gemini/antigravity-cli"))
    for extra in sorted(glob.glob(os.path.expanduser("~/.agy*-home/.gemini/antigravity-cli"))):
        candidates.append(extra)
    for base in candidates:
        tp = os.path.join(base, "brain", conv_id, ".system_generated", "logs", "transcript.jsonl")
        tfp = os.path.join(base, "brain", conv_id, ".system_generated", "logs", "transcript_full.jsonl")
        if os.path.isfile(tp):
            transcript_path = tp
            app_dir = base
            if os.path.isfile(tfp):
                transcript_full_path = tfp
            break

t_size = os.path.getsize(transcript_path) if transcript_path and os.path.isfile(transcript_path) else 0
tf_size = os.path.getsize(transcript_full_path) if transcript_full_path and os.path.isfile(transcript_full_path) else 0

editor_mode = None
if app_dir:
    sp = os.path.join(app_dir, "settings.json")
    try:
        d = json.load(open(sp, "r", encoding="utf-8"))
        if isinstance(d, dict):
            editor_mode = d.get("editorMode")
    except Exception:
        pass

# Pre-flight disk check on appDataDir / $HOME via df -P -B1
disk_info = None
disk_check_path = app_dir if (app_dir and os.path.exists(app_dir)) else os.path.expanduser("~")
if disk_check_path and os.path.exists(disk_check_path):
    rc_df, df_out, _ = run_cmd(["df", "-P", "-B1", disk_check_path], timeout=4)
    if rc_df == 0:
        for dline in df_out.splitlines():
            dline = dline.strip()
            if not dline or dline.lower().startswith("filesystem"):
                continue
            dm = re.match(r"^\\S+\\s+(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\d+(?:\\.\\d+)?)%\\s+(.+)$", dline)
            if dm:
                gib = float(1024 ** 3)
                disk_info = {
                    "path": disk_check_path,
                    "mount": dm.group(5).strip(),
                    "totalGiB": round(int(dm.group(1)) / gib, 1),
                    "availGiB": round(int(dm.group(3)) / gib, 1),
                    "usedPct": round(float(dm.group(4)), 1),
                }
                break

_, baseline_cap, _ = run_cmd(["tmux", "capture-pane", "-p", "-S", "-60", "-t", pane["tmuxPaneId"]], timeout=4)

print(json.dumps({
    "found": True,
    "pane": pane,
    "conversationId": conv_id,
    "appDataDir": app_dir,
    "editorMode": editor_mode,
    "transcriptPath": transcript_path,
    "transcriptFullPath": transcript_full_path,
    "transcriptSize": t_size,
    "transcriptFullSize": tf_size,
    "diskInfo": disk_info,
    "baselineCapture": baseline_cap,
}, ensure_ascii=False))
PYEOF
`;
}

/**
 * Build remote Python script that performs SAFE SELF-VERIFYING injection into a tmux pane:
 *  1. Loads single-line UTF-8 prompt into a named tmux buffer and bracketed-pastes (`paste-buffer -p -d`).
 *  2. Waits 350ms, captures pane, and verifies `[req:<6hex>]` actually appeared in the input box.
 *  3. If NOT visible:
 *     - For `agy` not already in `-- INSERT --`: sends `i`, waits 200ms, verifies vim insert mode (if stray `i` was typed in non-vim mode, sends `BSpace` and aborts!), re-pastes, and re-verifies.
 *     - For non-`agy` unchanged input: tries plain single-line `paste-buffer -d` and re-verifies.
 *     - If still not verified: aborts cleanly WITHOUT sending Enter or stray keys.
 *  4. Sends `C-m`, waits 350ms, verifies submission (input box cleared / transcript grew / cursor or output advanced);
 *     handles TUI needing a single second `C-m` cleanly.
 */
function buildSafeInjectScript({
  paneId,
  agentType,
  expectedCommand,
  prompt,
  reqTag,
  transcriptPath,
  baselineTranscriptSize,
}) {
  const cfgB64 = Buffer.from(JSON.stringify({
    paneId,
    agentType: agentType || 'shell',
    expectedCommand: expectedCommand || '',
    prompt,
    reqTag,
    bareReq: reqTag.replace(/^\[|\]$/g, ''),
    transcriptPath: transcriptPath || '',
    baselineTranscriptSize: Number(baselineTranscriptSize) || 0,
    bufName: `trainmon_${crypto.randomBytes(4).toString('hex')}`,
  }), 'utf8').toString('base64');

  return `
python3 - <<'PYEOF'
import base64, json, os, re, subprocess, time

cfg = json.loads(base64.b64decode("${cfgB64}").decode("utf-8"))
pane_id = cfg["paneId"]
agent_type = cfg["agentType"]
expected_cmd = (cfg.get("expectedCommand") or "").strip()
prompt_bytes = cfg["prompt"].encode("utf-8")
req_tag = cfg["reqTag"]
bare_req = cfg["bareReq"]
transcript_path = cfg["transcriptPath"]
base_t_size = int(cfg["baselineTranscriptSize"] or 0)
buf_name = cfg["bufName"]

ANSI_RE = re.compile(r"\\x1b\\[[0-?]*[ -/]*[@-~]|\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)|\\x1b[@-Z\\\\-_]")
RULE_RE = re.compile(r"^\\s*[─━═\\-]{12,}\\s*$")

def strip_ansi(s):
    return ANSI_RE.sub("", s or "").replace("\\r\\n", "\\n").replace("\\r", "\\n")

def collapse_ws(s):
    return re.sub(r"\\s+", "", strip_ansi(s))

def get_pane_command():
    p = subprocess.run(
        ["tmux", "display-message", "-p", "-t", pane_id, "#{pane_current_command}"],
        capture_output=True, text=True, timeout=3
    )
    return p.stdout.strip() if p.returncode == 0 else ""

def pane_command_matches():
    cur = get_pane_command()
    if not cur:
        return False, cur
    cur_l = cur.lower()
    if expected_cmd:
        exp_l = expected_cmd.lower()
        if cur_l == exp_l:
            return True, cur
        if agent_type == "agy" and re.match(r"^agy\\d*$", cur_l):
            return True, cur
        return False, cur
    if agent_type == "agy":
        return bool(re.match(r"^agy\\d*$", cur_l)), cur
    if agent_type in ("codex", "opencode", "claude"):
        return cur_l == agent_type, cur
    return True, cur

def abort_if_pane_exited(stage):
    ok_cmd, cur_cmd = pane_command_matches()
    if not ok_cmd:
        print(json.dumps({
            "ok": False,
            "error": f"Target pane process changed/exited before {stage} (expected {expected_cmd or agent_type}, got {cur_cmd or 'closed'}); aborted safely without sending stray keys",
        }, ensure_ascii=False))
        raise SystemExit(0)

def capture_screen():
    p = subprocess.run(["tmux", "capture-pane", "-p", "-t", pane_id], capture_output=True, text=True, timeout=4)
    return p.stdout if p.returncode == 0 else ""

def get_cursor():
    p = subprocess.run(
        ["tmux", "display-message", "-p", "-t", pane_id, "#{cursor_x} #{cursor_y}"],
        capture_output=True, text=True, timeout=3
    )
    if p.returncode == 0:
        parts = p.stdout.strip().split()
        if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
            return int(parts[0]), int(parts[1])
    return -1, -1

def split_agy(raw):
    lines = strip_ansi(raw).split("\\n")
    while lines and not lines[-1].strip():
        lines.pop()
    rules = [i for i, l in enumerate(lines) if RULE_RE.match(l)]
    if len(rules) < 2:
        return False, lines, "", "", lines[-1] if lines else ""
    last_rule = rules[-1]
    status = " ".join(l.strip() for l in lines[last_rule + 1:] if l.strip())
    rule_top = rule_bot = -1
    for r in range(len(rules) - 1, 0, -1):
        top, bot = rules[r - 1], rules[r]
        if 1 < (bot - top) <= 60:
            between = lines[top + 1:bot]
            if any(re.match(r"^\\s*>", l) for l in between):
                rule_top, rule_bot = top, bot
                break
    if rule_top == -1:
        return False, lines[:last_rule], "", "", status
    above = lines[:rule_top]
    inbox = "\\n".join(lines[rule_top + 1:rule_bot])
    below = "\\n".join(lines[rule_bot + 1:last_rule]) if rule_bot < last_rule else ""
    return True, above, inbox, below, status

def extract_input_text(raw):
    if agent_type == "agy":
        has_box, _, inbox, _, _ = split_agy(raw)
        if has_box:
            return inbox
    lines = [l for l in strip_ansi(raw).split("\\n") if l.strip()]
    if agent_type == "codex":
        for i in range(len(lines) - 1, -1, -1):
            if lines[i].lstrip().startswith("›"):
                return "\\n".join(lines[i:min(len(lines), i + 4)])
    return "\\n".join(lines[-16:])

PASTED_PILL_RE = re.compile(r"\\[Pasted(?:\\s+text)?\\b[^\\]]*\\]", re.IGNORECASE)

def normalize_inbox(text):
    s = re.sub(r"^\\s*>\\s*", "", strip_ansi(text or ""))
    return re.sub(r"\\s+", " ", s).strip()

def count_tag(text):
    c = collapse_ws(text)
    n = c.count(req_tag)
    if n == 0 and bare_req:
        n = c.count(bare_req)
    return n

def count_pasted_pills(text):
    norm = re.sub(r"\\s+", " ", strip_ansi(text or ""))
    return len(PASTED_PILL_RE.findall(norm))

def verify_pasted(after_raw, before_raw):
    if agent_type == "agy":
        has_box, _, after_inbox, _, _ = split_agy(after_raw)
        _, _, before_inbox, _, _ = split_agy(before_raw)
        if has_box:
            if count_tag(after_inbox) > count_tag(before_inbox):
                return True
            if count_pasted_pills(after_inbox) > count_pasted_pills(before_inbox):
                return True
            return False
        if count_tag(after_raw) > count_tag(before_raw):
            return True
        if count_pasted_pills(after_raw) > count_pasted_pills(before_raw):
            return True
        return False
    if count_tag(after_raw) > count_tag(before_raw):
        return True
    if count_pasted_pills(after_raw) > count_pasted_pills(before_raw):
        return True
    return False

def transcript_grew():
    if not transcript_path:
        return False
    try:
        return os.path.getsize(transcript_path) > base_t_size
    except Exception:
        return False

def verify_submitted(after_enter_raw, after_paste_raw, paste_cursor, before_raw):
    if transcript_grew():
        return True
    if agent_type == "agy":
        has_box, above, inbox, _, status = split_agy(after_enter_raw)
        _, _, before_inbox, _, _ = split_agy(before_raw)
        if has_box:
            # Input box no longer holds our request tag OR our pasted pill -> submitted!
            if count_tag(inbox) == 0 and count_pasted_pills(inbox) <= count_pasted_pills(before_inbox):
                return True
        else:
            # Prompt box disappeared because turn started
            return True
        if re.search(r"esc\\s+to\\s+(?:interrupt|cancel)", status, re.IGNORECASE):
            return True
        return False

    # Non-agy agents or plain terminal panes
    if agent_type == "codex":
        in_txt = extract_input_text(after_enter_raw)
        if count_tag(in_txt) == 0 and count_pasted_pills(in_txt) == 0:
            return True
    cur_now = get_cursor()
    if cur_now != paste_cursor and cur_now != (-1, -1):
        return True
    if strip_ansi(after_enter_raw).strip() != strip_ansi(after_paste_raw).strip():
        return True
    return False

def rollback_agy_draft_if_clean_before(before_inbox_str):
    if agent_type != "agy" or normalize_inbox(before_inbox_str) != "":
        return
    try:
        ok_cmd, _ = pane_command_matches()
        if not ok_cmd:
            return
        cur = capture_screen()
        has_box, _, cur_inbox, _, cur_status = split_agy(cur)
        if not has_box or normalize_inbox(cur_inbox) == "":
            return
        subprocess.run(["tmux", "send-keys", "-t", pane_id, "C-u"], capture_output=True, timeout=3)
        time.sleep(0.15)
        ok_cmd2, _ = pane_command_matches()
        if not ok_cmd2:
            return
        cur2 = capture_screen()
        has_box2, _, cur_inbox2, _, cur_status2 = split_agy(cur2)
        if has_box2 and normalize_inbox(cur_inbox2) != "" and "-- INSERT --" not in cur_status2:
            subprocess.run(["tmux", "send-keys", "-t", pane_id, "d", "d"], capture_output=True, timeout=3)
            time.sleep(0.15)
    except Exception:
        pass

def paste_once(bracketed=True):
    p1 = subprocess.run(["tmux", "load-buffer", "-b", buf_name, "-"], input=prompt_bytes, capture_output=True, timeout=4)
    if p1.returncode != 0:
        raise RuntimeError(f"tmux load-buffer failed: {p1.stderr.decode('utf-8', 'ignore').strip()}")
    cmd = ["tmux", "paste-buffer"]
    if bracketed:
        cmd.append("-p")
    cmd.extend(["-d", "-b", buf_name, "-t", pane_id])
    p2 = subprocess.run(cmd, capture_output=True, text=True, timeout=4)
    if p2.returncode != 0:
        raise RuntimeError(f"tmux paste-buffer failed: {p2.stderr.strip()}")

def cleanup_buffer():
    subprocess.run(["tmux", "delete-buffer", "-b", buf_name], capture_output=True, timeout=2)

try:
    abort_if_pane_exited("initial paste")
    before_raw = capture_screen()
    _, _, before_inbox, _, before_status = split_agy(before_raw) if agent_type == "agy" else (False, [], "", "", "")
    before_has_insert = "-- INSERT --" in before_status

    used_vim_insert = False
    used_plain_paste = False

    # Attempt 1: Bracketed paste directly (works in agy insert mode, agy non-vim mode, and modern agy normal mode)
    paste_once(bracketed=True)
    time.sleep(0.35)
    after_paste = capture_screen()
    verified = verify_pasted(after_paste, before_raw)

    # Attempt 2: Recovery ONLY if Attempt 1 did not visibly populate the input box
    if not verified:
        abort_if_pane_exited("retry paste")
        _, _, after_inbox1, _, _ = split_agy(after_paste) if agent_type == "agy" else (False, [], "", "", "")
        inbox_unchanged = normalize_inbox(after_inbox1) == normalize_inbox(before_inbox)
        if agent_type == "agy" and not before_has_insert and inbox_unchanged:
            # Possibly vim NORMAL mode where bracketed paste was ignored: try entering insert mode via 'i'
            subprocess.run(["tmux", "send-keys", "-t", pane_id, "i"], check=True, timeout=4)
            time.sleep(0.20)
            abort_if_pane_exited("post-i check")
            after_i = capture_screen()
            has_box_i, _, inbox_i, _, status_i = split_agy(after_i)
            now_has_insert = "-- INSERT --" in status_i
            inbox_i_clean = normalize_inbox(inbox_i)
            before_inbox_clean = normalize_inbox(before_inbox)
            # Safety guard: if '-- INSERT --' did NOT appear and a literal 'i' was inserted, undo it cleanly and abort!
            if not now_has_insert and inbox_i_clean == (before_inbox_clean + "i"):
                subprocess.run(["tmux", "send-keys", "-t", pane_id, "BSpace"], check=True, timeout=4)
                print(json.dumps({
                    "ok": False,
                    "error": "Prompt paste did not appear in agy input box and pane is not in vim normal mode (aborted safely without sending Enter)",
                    "tail": "\\n".join(strip_ansi(after_paste).splitlines()[-8:]),
                }, ensure_ascii=False))
                raise SystemExit(0)

            used_vim_insert = True
            paste_once(bracketed=True)
            time.sleep(0.35)
            after_paste = capture_screen()
            verified = verify_pasted(after_paste, before_raw)
        elif agent_type != "agy":
            # Non-agy TUI that may not accept bracketed paste escape codes; single-line prompt has no newlines
            used_plain_paste = True
            paste_once(bracketed=False)
            time.sleep(0.35)
            after_paste = capture_screen()
            verified = verify_pasted(after_paste, before_raw)

    if not verified:
        rollback_agy_draft_if_clean_before(before_inbox)
        print(json.dumps({
            "ok": False,
            "error": f"Self-verification failed: {req_tag} (or paste pill) did not appear in pane input area after paste (aborted safely before Enter)",
            "usedVimInsert": used_vim_insert,
            "usedPlainPaste": used_plain_paste,
            "tail": "\\n".join(strip_ansi(after_paste).splitlines()[-8:]),
        }, ensure_ascii=False))
        raise SystemExit(0)

    # Verified in input box -> send Enter (C-m) and verify submission
    abort_if_pane_exited("submit Enter")
    paste_cursor = get_cursor()
    subprocess.run(["tmux", "send-keys", "-t", pane_id, "C-m"], check=True, timeout=4)
    enter_count = 1
    time.sleep(0.35)
    after_enter = capture_screen()
    submitted = verify_submitted(after_enter, after_paste, paste_cursor, before_raw)

    if not submitted:
        abort_if_pane_exited("second Enter")
        # Some TUIs treat first Enter after bracketed paste as paste-confirm; retry ONE second C-m
        time.sleep(0.15)
        subprocess.run(["tmux", "send-keys", "-t", pane_id, "C-m"], check=True, timeout=4)
        enter_count = 2
        time.sleep(0.45)
        after_enter = capture_screen()
        submitted = verify_submitted(after_enter, after_paste, paste_cursor, before_raw)

    if not submitted:
        rollback_agy_draft_if_clean_before(before_inbox)
        print(json.dumps({
            "ok": False,
            "error": f"Prompt {req_tag} pasted into input box, but Enter (C-m x{enter_count}) did not submit it",
            "usedVimInsert": used_vim_insert,
            "enterCount": enter_count,
            "tail": "\\n".join(strip_ansi(after_enter).splitlines()[-8:]),
        }, ensure_ascii=False))
        raise SystemExit(0)

    print(json.dumps({
        "ok": True,
        "usedVimInsert": used_vim_insert,
        "usedPlainPaste": used_plain_paste,
        "enterCount": enter_count,
    }, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
finally:
    cleanup_buffer()
PYEOF
`;
}

/**
 * Build remote Python script to poll appended entries from `transcript.jsonl` (hydrating any truncated
 * content from `transcript_full.jsonl` via step_index) AND capture a quick pane status snapshot.
 */
function buildTranscriptPollScript({
  paneId,
  transcriptPath,
  transcriptFullPath,
  baselineTranscriptSize,
  baselineTranscriptFullSize,
}) {
  const cfgB64 = Buffer.from(JSON.stringify({
    paneId,
    transcriptPath: transcriptPath || '',
    transcriptFullPath: transcriptFullPath || '',
    baseSize: Number(baselineTranscriptSize) || 0,
    baseFullSize: Number(baselineTranscriptFullSize) || 0,
  }), 'utf8').toString('base64');

  return `
python3 - <<'PYEOF'
import base64, json, os, subprocess

cfg = json.loads(base64.b64decode("${cfgB64}").decode("utf-8"))
tp = cfg["transcriptPath"]
tfp = cfg["transcriptFullPath"]
base_size = int(cfg["baseSize"] or 0)
base_full_size = int(cfg["baseFullSize"] or 0)

def read_appended_jsonl(path, offset):
    entries = []
    if not path or not os.path.isfile(path):
        return entries
    size = os.path.getsize(path)
    seek_pos = offset if 0 <= offset <= size else max(0, size - 131072)
    with open(path, "rb") as f:
        f.seek(seek_pos)
        raw = f.read()
    text = raw.decode("utf-8", "ignore")
    lines = text.splitlines()
    if seek_pos > 0 and seek_pos != offset and lines:
        lines = lines[1:]
    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            entries.append(json.loads(line))
        except Exception:
            continue
    return entries

entries = read_appended_jsonl(tp, base_size)

# Hydrate any truncated 'content' fields from transcript_full.jsonl using step_index
need_full_steps = set()
for e in entries:
    tf = e.get("truncated_fields")
    if isinstance(tf, list) and "content" in tf and isinstance(e.get("step_index"), int):
        need_full_steps.add(e["step_index"])

if need_full_steps and tfp and os.path.isfile(tfp):
    full_entries = read_appended_jsonl(tfp, base_full_size)
    full_map = {}
    for fe in full_entries:
        si = fe.get("step_index")
        if isinstance(si, int) and si in need_full_steps and isinstance(fe.get("content"), str):
            full_map[si] = fe["content"]
    for e in entries:
        si = e.get("step_index")
        if si in full_map:
            e["content"] = full_map[si]

# Compact payload (strip huge thinking blobs; keep content & tool_calls intact)
compact = []
for e in entries:
    item = {
        "step_index": e.get("step_index"),
        "source": e.get("source"),
        "type": e.get("type"),
        "status": e.get("status"),
        "created_at": e.get("created_at"),
    }
    if isinstance(e.get("content"), str):
        # Keep full content for PLANNER_RESPONSE and USER_INPUT; trim verbose tool outputs
        typ = str(e.get("type") or "").upper()
        if typ in ("PLANNER_RESPONSE", "USER_INPUT") or str(e.get("source") or "").upper() in ("USER_EXPLICIT", "USER"):
            item["content"] = e["content"]
        else:
            item["content"] = e["content"][:400]
    if isinstance(e.get("tool_calls"), list):
        item["tool_calls"] = [{"name": tc.get("name")} for tc in e["tool_calls"] if isinstance(tc, dict)]
    compact.append(item)

cap = ""
try:
    p = subprocess.run(["tmux", "capture-pane", "-p", "-t", cfg["paneId"]], capture_output=True, text=True, timeout=3)
    if p.returncode == 0:
        cap = p.stdout
except Exception:
    pass

print(json.dumps({"entries": compact, "capture": cap}, ensure_ascii=False))
PYEOF
`;
}

/**
 * Build remote Python script for polling pane scrollback (`tmux capture-pane -p -S -250`).
 */
function buildPanePollScript(paneId) {
  const pidB64 = Buffer.from(String(paneId), 'utf8').toString('base64');
  return `
python3 - <<'PYEOF'
import base64, json, subprocess
pane_id = base64.b64decode("${pidB64}").decode("utf-8")
p = subprocess.run(["tmux", "capture-pane", "-p", "-S", "-250", "-t", pane_id], capture_output=True, text=True, timeout=4)
print(json.dumps({"ok": p.returncode == 0, "capture": p.stdout if p.returncode == 0 else "", "stderr": p.stderr}, ensure_ascii=False))
PYEOF
`;
}

/**
 * Live Hybrid AI Query:
 * Injects a clean single-line tagged prompt via safe self-verifying tmux bracketed paste,
 * then polls `agy` transcript.jsonl (with transcript_full.jsonl hydration) or tmux capture-pane for the response.
 */
export async function queryPaneLive({
  host,
  target,
  tmuxPaneId,
  agentType = 'unknown',
  conversationId = null,
  appDataDir = null,
  promptText,
  controlDir,
  timeoutMs = DEFAULT_LIVE_TIMEOUT_MS,
  onProgress,
  _execSsh = sshExec,
  _pollIntervalMs = LIVE_POLL_INTERVAL_MS,
} = {}) {
  const startMs = Date.now();
  const startedAt = formatLocalIso(new Date(startMs));
  const deadline = startMs + Math.max(10_000, Number(timeoutMs) || DEFAULT_LIVE_TIMEOUT_MS);
  const tracker = createTraceTracker(onProgress);

  const buildLiveMeta = (sources = ['pane']) => ({
    engine: 'live',
    sources,
    transcriptTurns: 0,
    swarmPosts: 0,
    siblingPanes: [],
    model: null,
    trace: tracker.getTrace(),
  });

  const makeFailure = (error, rawText = '', sources = ['pane']) => {
    const finishedAt = formatLocalIso();
    return {
      ok: false,
      mode: 'live',
      rawText,
      parsed: null,
      error: String(error || 'Live query failed'),
      meta: buildLiveMeta(sources),
      startedAt,
      finishedAt,
      durationMs: Math.max(0, Date.now() - startMs),
    };
  };

  try {
    if (!host) return makeFailure('host is required');
    if (!tmuxPaneId && !target) return makeFailure('tmuxPaneId or target is required');

    const { prompt: singlePrompt, reqTag } = buildTaggedSingleLinePrompt(promptText);
    tracker.start('disk_preflight', '远端定位与磁盘安全检查', `定位窗格与检查磁盘余量 (${reqTag})`, `定位远端窗格与对话基线 (${reqTag})...`);

    // 1. Resolve live pane + exact agy transcript path + byte baseline
    const baseRes = await _execSsh(
      host,
      buildBaselineScript({ target, tmuxPaneId, conversationId, appDataDir }),
      { controlDir, timeoutMs: Math.min(15_000, Math.max(5000, deadline - Date.now())) },
    );
    const baseline = parseRemoteJsonStdout(baseRes.stdout);
    if (!baseline?.found || !baseline?.pane?.tmuxPaneId) {
      const errMsg = baseline?.error || `Target pane not found on ${host}: ${tmuxPaneId || target}`;
      tracker.finish('disk_preflight', { status: 'error', detail: errMsg, stepText: errMsg });
      return makeFailure(errMsg);
    }

    const resolvedPaneId = baseline.pane.tmuxPaneId;
    const resolvedConvId = baseline.conversationId || conversationId || null;
    const resolvedTranscriptPath = baseline.transcriptPath || null;
    const resolvedTranscriptFullPath = baseline.transcriptFullPath || null;
    const baseTranscriptSize = Number(baseline.transcriptSize) || 0;
    const baseTranscriptFullSize = Number(baseline.transcriptFullSize) || 0;
    const resolvedEditorMode = baseline.editorMode || null;

    // Infer agentType if caller passed 'unknown'
    let effectiveAgent = agentType;
    if (!effectiveAgent || effectiveAgent === 'unknown') {
      const cmdLow = String(baseline.pane.currentCommand || '').toLowerCase();
      if (cmdLow === 'agy' || resolvedTranscriptPath) effectiveAgent = 'agy';
      else if (cmdLow === 'codex') effectiveAgent = 'codex';
      else if (cmdLow === 'opencode') effectiveAgent = 'opencode';
      else if (cmdLow === 'claude') effectiveAgent = 'claude';
      else if (cmdLow === 'node' || cmdLow === 'gemini') effectiveAgent = 'gemini';
      else effectiveAgent = 'shell';
    }

    // 1.5 Pre-flight remote disk safety guard (block live injection if <5 GiB free or >=98% used)
    const diskCheck = checkRemoteDiskSafety(baseline.diskInfo);
    if (!diskCheck.ok) {
      tracker.finish('disk_preflight', {
        status: 'error',
        detail: diskCheck.error,
        stepText: '远端磁盘空间不足，已安全拦截实盘注入',
      });
      return makeFailure(diskCheck.error);
    }

    const diskDesc = baseline.diskInfo
      ? `${baseline.diskInfo.mount} 剩余 ${baseline.diskInfo.availGiB} GiB (${baseline.diskInfo.usedPct}%)`
      : '磁盘检查通过';
    tracker.finish('disk_preflight', {
      status: 'done',
      detail: `窗格 ${resolvedPaneId} (${effectiveAgent}) · ${diskDesc}`,
      items: [
        `目标: ${baseline.pane.target || target} (${resolvedPaneId})`,
        ...(resolvedConvId ? [`conversationId: ${resolvedConvId.slice(0, 8)}...`] : []),
      ],
    });

    // 2. Safe self-verifying injection into remote tmux pane
    tracker.start('safe_inject', '安全粘贴指令并校验回显', `单行 bracketed paste + 回显校验 (${reqTag})`, '安全注入单行询问指令并校验回显...');
    const injectRes = await _execSsh(
      host,
      buildSafeInjectScript({
        paneId: resolvedPaneId,
        agentType: effectiveAgent,
        expectedCommand: baseline.pane.currentCommand || '',
        prompt: singlePrompt,
        reqTag,
        transcriptPath: resolvedTranscriptPath,
        baselineTranscriptSize: baseTranscriptSize,
      }),
      { controlDir, timeoutMs: Math.min(20_000, Math.max(8000, deadline - Date.now())) },
    );
    const injectInfo = parseRemoteJsonStdout(injectRes.stdout);
    if (!injectInfo?.ok) {
      const errMsg = injectInfo?.error || 'Safe tmux injection failed';
      tracker.finish('safe_inject', { status: 'error', detail: errMsg, stepText: errMsg });
      return makeFailure(errMsg);
    }

    const useTranscriptPolling = Boolean(effectiveAgent === 'agy' && resolvedConvId && resolvedTranscriptPath);
    const liveSources = useTranscriptPolling ? ['pane', 'transcript'] : ['pane'];
    tracker.finish('safe_inject', {
      status: 'done',
      detail: `已校验并提交 (${reqTag}${injectInfo.usedVimInsert ? ' · 已切 Vim 插入模式' : ''} · Enter ×${injectInfo.enterCount || 1})`,
    });

    const waitInitText = useTranscriptPolling
      ? `指令已提交${injectInfo.usedVimInsert ? ' (已切换 Vim 插入模式)' : ''}，监听 agy 对话日志...`
      : '指令已提交，等待 AI 回复...';
    tracker.start('wait_reply', '等待主 AI 回复', useTranscriptPolling ? '轮询 transcript.jsonl 新增回复' : '轮询 tmux 窗格输出', waitInitText);

    // 3. Poll for completion
    let rawText = '';
    let lastNonSentinelText = '';
    let lastStableCount = 0;
    let lastTranscriptStep = null;
    let transcriptMissingUserPolls = 0;
    let fallbackToPane = !useTranscriptPolling;

    while (Date.now() < deadline) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      await sleep(Math.min(_pollIntervalMs, remainingMs));
      if (Date.now() >= deadline) break;

      if (!fallbackToPane && useTranscriptPolling) {
        let poll;
        try {
          const pollRes = await _execSsh(
            host,
            buildTranscriptPollScript({
              paneId: resolvedPaneId,
              transcriptPath: resolvedTranscriptPath,
              transcriptFullPath: resolvedTranscriptFullPath,
              baselineTranscriptSize: baseTranscriptSize,
              baselineTranscriptFullSize: baseTranscriptFullSize,
            }),
            { controlDir, timeoutMs: Math.min(12_000, Math.max(4000, deadline - Date.now())) },
          );
          poll = parseRemoteJsonStdout(pollRes.stdout);
        } catch {
          continue;
        }

        const rep = extractLatestTranscriptReply(poll.entries || [], reqTag);
        const paneStatus = analyzePaneOutput(poll.capture || '', {
          agentType: 'agy',
          editorMode: resolvedEditorMode,
        });

        if (!rep.foundUser) {
          transcriptMissingUserPolls += 1;
          tracker.update('wait_reply', '等待 agy 记录本次请求...', '指令已发送，等待 agy 接收请求...');
          // If after ~20s transcript still hasn't recorded our user prompt (e.g. switched conversation), check pane output too
          if (transcriptMissingUserPolls >= 8) {
            const paneAfter = extractAfterReqTag(poll.capture || '', reqTag);
            if (paneAfter && SENTINEL_END_WRAP_RE.test(paneAfter)) {
              SENTINEL_END_WRAP_RE.lastIndex = 0;
              rawText = stripTrailingTuiChrome(paneAfter, 'agy');
              break;
            }
            SENTINEL_END_WRAP_RE.lastIndex = 0;
          }
          continue;
        }

        if (rep.hasSentinel && rep.readyCandidate) {
          rawText = rep.readyCandidate;
          tracker.finish('wait_reply', { status: 'done', detail: `已从 transcript 捕获完整回复 (${rawText.length} 字符)`, stepText: '已捕获完整结构化回复，正在解析...' });
          break;
        }

        if (rep.readyCandidate) {
          // Non-sentinel assistant text turn: check if parseable immediately, or wait 1 extra poll cycle if idle
          const quickParse = parseAiReport(rep.readyCandidate);
          if (quickParse.ok) {
            rawText = rep.readyCandidate;
            tracker.finish('wait_reply', { status: 'done', detail: `已捕获回复 (${rawText.length} 字符)`, stepText: '已捕获回复，正在解析...' });
            break;
          }
          if (rep.latestStepIndex === lastTranscriptStep && !paneStatus.agentBusy) {
            lastStableCount += 1;
            if (lastStableCount >= 2) {
              rawText = rep.readyCandidate;
              tracker.finish('wait_reply', { status: 'done', detail: `已捕获回复 (${rawText.length} 字符)` });
              break;
            }
          } else {
            lastTranscriptStep = rep.latestStepIndex;
            lastStableCount = 1;
          }
        } else {
          lastStableCount = 0;
          if (rep.lastToolName) {
            tracker.update('wait_reply', `主 AI 正在只读检查 (${rep.lastToolName})`, `AI 正在只读检查训练状态 (${rep.lastToolName})...`);
          } else {
            tracker.update('wait_reply', '主 AI 正在汇总多阶段进度与 ETA', 'AI 正在汇总多阶段进度与 ETA...');
          }
        }
        continue;
      }

      // Pane capture polling (non-agy agents or fallback)
      let poll;
      try {
        const pollRes = await _execSsh(
          host,
          buildPanePollScript(resolvedPaneId),
          { controlDir, timeoutMs: Math.min(12_000, Math.max(4000, deadline - Date.now())) },
        );
        poll = parseRemoteJsonStdout(pollRes.stdout);
      } catch {
        continue;
      }

      const cap = poll?.capture || '';
      const after = extractAfterReqTag(cap, reqTag);
      if (after == null) {
        tracker.update('wait_reply', '等待窗格刷新回复...', '等待窗格刷新回复...');
        continue;
      }

      const cleanedReply = stripTrailingTuiChrome(after, effectiveAgent);
      SENTINEL_END_WRAP_RE.lastIndex = 0;
      SENTINEL_START_WRAP_RE.lastIndex = 0;
      const hasEndSentinel = SENTINEL_END_WRAP_RE.test(cleanedReply);
      SENTINEL_END_WRAP_RE.lastIndex = 0;

      if (hasEndSentinel) {
        const quick = parseAiReport(cleanedReply);
        if (quick.ok) {
          rawText = cleanedReply;
          tracker.finish('wait_reply', { status: 'done', detail: `已从窗格捕获完整回复 (${rawText.length} 字符)`, stepText: '已从窗格捕获完整回复，正在解析...' });
          break;
        }
        // Sentinel end seen, wait one stability tick if still streaming
        if (cleanedReply === lastNonSentinelText) {
          rawText = cleanedReply;
          tracker.finish('wait_reply', { status: 'done', detail: `已从窗格捕获回复 (${rawText.length} 字符)` });
          break;
        }
        lastNonSentinelText = cleanedReply;
        continue;
      }

      const paneStatus = analyzePaneOutput(cap, {
        agentType: effectiveAgent,
        editorMode: resolvedEditorMode,
      });

      if (cleanedReply.length >= 20 && !paneStatus.agentBusy) {
        const quick = parseAiReport(cleanedReply);
        if (quick.ok) {
          rawText = cleanedReply;
          tracker.finish('wait_reply', { status: 'done', detail: `已从窗格捕获回复 (${rawText.length} 字符)` });
          break;
        }
        if (cleanedReply === lastNonSentinelText) {
          lastStableCount += 1;
          if (lastStableCount >= 2 && (Date.now() - startMs) >= 4000) {
            rawText = cleanedReply;
            tracker.finish('wait_reply', { status: 'done', detail: `已从窗格捕获回复 (${rawText.length} 字符)` });
            break;
          }
        } else {
          lastNonSentinelText = cleanedReply;
          lastStableCount = 1;
        }
      } else {
        const waitTxt = paneStatus.agentBusy ? 'AI 正在思考并检查训练状态...' : '等待 AI 输出结果...';
        tracker.update('wait_reply', waitTxt, waitTxt);
      }
    }

    if (!rawText) {
      const errMsg = `Timed out waiting for AI reply after ${Math.round((Date.now() - startMs) / 1000)}s`;
      tracker.finish('wait_reply', { status: 'error', detail: errMsg });
      return makeFailure(errMsg, '', liveSources);
    }

    tracker.start('parse_json', '解析结构化 JSON 报告', '提取并校验训练阶段与 ETA 字段', '正在解析结构化 JSON 报告...');
    const finishedAt = formatLocalIso();
    const parseRes = parseAiReport(rawText, finishedAt);
    if (parseRes.ok && parseRes.report) {
      const rpt = parseRes.report;
      const etaLabel = formatShortEtaLabel(rpt.overall_eta_iso);
      tracker.finish('parse_json', {
        status: 'done',
        detail: `解析成功 · ${rpt.stages?.length || 0} 阶段 · 置信度 ${rpt.confidence}${etaLabel ? ` · 预计 ${etaLabel}` : ''}`,
      });
    } else {
      tracker.finish('parse_json', {
        status: 'error',
        detail: parseRes.error || 'JSON 解析失败',
      });
    }

    return {
      ok: Boolean(parseRes.ok && parseRes.report),
      mode: 'live',
      rawText,
      parsed: parseRes.ok ? parseRes.report : null,
      error: parseRes.ok ? null : (parseRes.error || 'Failed to parse JSON report from AI reply'),
      meta: buildLiveMeta(liveSources),
      startedAt,
      finishedAt,
      durationMs: Math.max(0, Date.now() - startMs),
    };
  } catch (err) {
    return makeFailure(err?.message || String(err));
  }
}

const SIBLING_EXCLUDED_CMDS = new Set([
  'agy', 'codex', 'opencode', 'claude', 'gemini', 'dsh-tui',
  'nvitop', 'nvtop', 'htop', 'btop', 'top', 'glances', 'clash-verge-tui',
]);

const TRAINING_SIGNAL_PATTERNS = [
  /Learning\s+iteration\s+\d+/i,
  /Iteration\s+time\s*:/i,
  /\bETA\s*:/i,
  /Mean\s+(?:reward|value_loss|surrogate|actor|mix)/i,
  /\b(?:train\.py|rsl_rl|checkpoint|model_\d+\.pt)\b/i,
  /\b(?:steps\/s|s\/iter|s\/u|non_finite|loss\s*[=:])/i,
  /\b(?:iter(?:ation)?|step|epoch|update)\s*[:=#]?\s*\d+\s*\/\s*\d+/i,
];

const MODERATE_SIGNAL_PATTERNS = [
  /\b(?:CUDA|GPU|torch|isaac|eval|rollout|wandb|swanlab|tensorboard)\b/i,
  /\b(?:docker|python3?)\b/i,
];

/**
 * Parse `.system_generated/swarm/plan.json` into a compact human-readable summary string.
 * Exported as a pure function for unit testing.
 */
export function parseSwarmPlan(rawPlanInput) {
  if (!rawPlanInput) return null;
  let obj = rawPlanInput;
  if (typeof rawPlanInput === 'string') {
    const trimmed = rawPlanInput.trim();
    if (!trimmed) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  const lines = [];
  if (obj.goal && typeof obj.goal === 'object') {
    const title = String(obj.goal.title || '').trim();
    const line = String(obj.goal.line || '').trim();
    if (title || line) {
      lines.push(`Goal: ${[title, line].filter(Boolean).join(' — ')}`);
    }
  } else if (typeof obj.goal === 'string' && obj.goal.trim()) {
    lines.push(`Goal: ${obj.goal.trim()}`);
  }

  if (obj.tasks && typeof obj.tasks === 'object' && !Array.isArray(obj.tasks)) {
    const entries = Object.entries(obj.tasks)
      .filter(([k, v]) => k && v)
      .slice(0, 8)
      .map(([k, v]) => `${k}: ${String(v).trim().slice(0, 140)}`);
    if (entries.length > 0) {
      lines.push(`Workers: ${entries.join(' | ')}`);
    }
  }

  if (Array.isArray(obj.threads) && obj.threads.length > 0) {
    const threadSummaries = obj.threads
      .slice(0, 6)
      .map((th) => {
        if (!th || typeof th !== 'object') return '';
        const t = String(th.title || th.id || '').trim();
        const g = String(th.goal || '').trim();
        return [t, g].filter(Boolean).join(': ').slice(0, 180);
      })
      .filter(Boolean);
    if (threadSummaries.length > 0) {
      lines.push(`Threads: ${threadSummaries.join(' ; ')}`);
    }
  }

  const out = lines.join('\n').trim();
  return out ? out.slice(0, 1200) : null;
}

/**
 * Parse `.system_generated/swarm/board.jsonl` lines into the last `maxPosts` structured posts.
 * Exported as a pure function for unit testing.
 */
export function parseSwarmBoard(rawBoardJsonl, { maxPosts = 20, maxCharsPerPost = 450 } = {}) {
  const posts = [];
  const rawLines = Array.isArray(rawBoardJsonl)
    ? rawBoardJsonl
    : String(rawBoardJsonl || '').split(/\r?\n/);

  for (const rawLine of rawLines) {
    let entry = rawLine;
    if (typeof rawLine === 'string') {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
    }
    if (!entry || typeof entry !== 'object') continue;
    const text = String(entry.text ?? entry.message ?? entry.content ?? '').trim();
    if (!text) continue;
    posts.push({
      seq: typeof entry.seq === 'number' ? entry.seq : null,
      agent: String(entry.agent || entry.sender || 'unknown').trim(),
      time: entry.time ? String(entry.time) : (entry.created_at ? String(entry.created_at) : ''),
      text: text.length > maxCharsPerPost ? `${text.slice(0, maxCharsPerPost)}...` : text,
    });
  }

  const sliced = posts.slice(-Math.max(1, maxPosts));
  return {
    posts: sliced,
    totalParsed: posts.length,
  };
}

/**
 * Filter, score, and budget-cap sibling panes in the same tmux session to surface live training stdout
 * (e.g. `docker`/`python`/`bash` panes running RSL-RL/PyTorch loops) while excluding AI & nvitop panes.
 * Exported as a pure function for unit testing.
 */
export function selectRelevantSiblingPanes(
  siblingCandidates,
  {
    targetPaneId = '',
    preferredTarget = '',
    maxPanes = 4,
    maxLinesPerPane = 25,
    maxTotalChars = 6000,
  } = {},
) {
  const list = Array.isArray(siblingCandidates) ? siblingCandidates : [];
  const cleanPreferred = String(preferredTarget || '').trim();
  const scored = [];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const paneId = String(item.tmuxPaneId || '').trim();
    if (targetPaneId && paneId === targetPaneId) continue;
    const itemTarget = String(item.target || paneId).trim();
    const isPreferred = Boolean(cleanPreferred && (itemTarget === cleanPreferred || paneId === cleanPreferred));

    const cmd = String(item.currentCommand || '').trim().toLowerCase();
    const title = String(item.title || '').trim();
    const titleLow = title.toLowerCase();
    if (
      !isPreferred && (
        SIBLING_EXCLUDED_CMDS.has(cmd) ||
        /^agy\d*$/.test(cmd) ||
        title.startsWith('OC |') ||
        title.startsWith('✦') ||
        /^agy\d*\b/.test(titleLow) ||
        titleLow === 'nvitop' ||
        titleLow === 'nvtop'
      )
    ) {
      continue;
    }

    const cleanCapture = stripAnsi(item.capture || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    // Also skip panes whose terminal output is an AI agent TUI (even if the agent recently exited to zsh)
    if (!isPreferred && /(?:\?\s*for shortcuts|Ask Codex to do anything|Gemini 4 Neon|alt\+s\s+board)/i.test(cleanCapture)) {
      continue;
    }
    const nonEmpty = cleanCapture
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    if (nonEmpty.length === 0) continue;

    // Keep the last ~35 lines for scoring (so RSL-RL Learning iteration + ETA both stay visible)
    const windowLines = nonEmpty.slice(-Math.max(maxLinesPerPane, 35));
    const blob = windowLines.join('\n');

    let score = isPreferred ? 100 : 0;
    for (const re of TRAINING_SIGNAL_PATTERNS) {
      if (re.test(blob)) score += 5;
    }
    for (const re of MODERATE_SIGNAL_PATTERNS) {
      if (re.test(blob) || re.test(cmd)) score += 2;
    }
    if (cmd === 'docker' || cmd.startsWith('python')) {
      score += 1;
    }
    // Skip idle bare shell prompts with no training or active output signals (unless explicitly requested)
    const lastLine = nonEmpty[nonEmpty.length - 1].trim();
    const looksIdlePrompt = nonEmpty.length <= 3 && /[$#%❯>]\s*$/.test(lastLine) && score < 5;
    if (!isPreferred && (looksIdlePrompt || score <= 0)) continue;

    // Build concise snippet: preserve the last Learning iteration/epoch header if just above maxLinesPerPane
    let chosenLines = nonEmpty.slice(-maxLinesPerPane);
    const hasIterHeader = chosenLines.some((l) => /Learning\s+iteration|iter(?:ation)?\s+\d+\s*\/\s*\d+/i.test(l));
    if (!hasIterHeader) {
      const earlier = nonEmpty.slice(-45, -maxLinesPerPane);
      for (let i = earlier.length - 1; i >= 0; i -= 1) {
        if (/Learning\s+iteration|iter(?:ation)?\s+\d+\s*\/\s*\d+/i.test(earlier[i])) {
          chosenLines = [earlier[i], ...chosenLines.slice(-(maxLinesPerPane - 1))];
          break;
        }
      }
    }

    scored.push({
      target: String(item.target || paneId),
      tmuxPaneId: paneId,
      currentCommand: String(item.currentCommand || ''),
      title,
      score,
      lines: chosenLines,
    });
  }

  scored.sort((a, b) => b.score - a.score || a.target.localeCompare(b.target));
  const top = scored.slice(0, Math.max(1, maxPanes));
  const perPaneBudget = Math.max(400, Math.floor(maxTotalChars / Math.max(1, top.length)));

  const selected = [];
  let usedChars = 0;
  for (const s of top) {
    const remaining = maxTotalChars - usedChars;
    if (remaining < 200) break;
    const rawSnippet = s.lines.join('\n');
    const budget = Math.min(perPaneBudget, remaining);
    const snippet = rawSnippet.length > budget ? rawSnippet.slice(-budget) : rawSnippet;
    usedChars += snippet.length;
    selected.push({
      target: s.target,
      tmuxPaneId: s.tmuxPaneId,
      currentCommand: s.currentCommand,
      title: s.title,
      score: s.score,
      snippet,
    });
  }

  return {
    selected,
    paneTargets: selected.map((s) => s.target),
  };
}

/**
 * Build standardized Shadow Fork context source metadata.
 * Exported as a pure function for unit testing.
 */
export function buildShadowForkMeta({
  hasPane = false,
  transcriptTurns = 0,
  swarmPlan = null,
  swarmPosts = 0,
  siblingPanes = [],
  hasGpu = false,
  model = null,
  trace = [],
} = {}) {
  const sources = [];
  if (hasPane) sources.push('pane');
  if (transcriptTurns > 0) sources.push('transcript');
  if (swarmPlan || swarmPosts > 0) sources.push('swarm');
  if (Array.isArray(siblingPanes) && siblingPanes.length > 0) sources.push('siblings');
  if (hasGpu) sources.push('gpu');

  return {
    engine: 'shadow-fork',
    sources,
    transcriptTurns: Number(transcriptTurns) || 0,
    swarmPosts: Number(swarmPosts) || 0,
    siblingPanes: Array.isArray(siblingPanes) ? [...siblingPanes] : [],
    model: model ? String(model) : null,
    trace: Array.isArray(trace) ? trace : [],
  };
}

/**
 * Format fused Shadow Fork context into a high-signal, single-turn local headless `agy` prompt.
 * Exported as a pure function for unit testing.
 */
export function formatShadowForkPrompt({
  nowIso,
  host,
  target,
  tmuxPaneId,
  agentType,
  cwd,
  badges = [],
  gpuContext = [],
  gpuSummaryFallback = '',
  transcriptEntries = [],
  swarmPlan = null,
  swarmPosts = [],
  artifactFiles = [],
  latestArtifact = null,
  siblingPanes = [],
  paneCapture = '',
  userPromptText = '',
  taskLabel = '',
  taskScope = '',
  gpuHints = [],
  trainTarget = '',
  compact = false,
} = {}) {
  const gpuBlock = formatGpuContextForPrompt(gpuContext, gpuSummaryFallback);

  // Crisp budgets (~12-15KB total normal; ~7-8KB compact retry) prioritizing newest high-signal evidence
  const txBudget = compact ? 2400 : 4800;
  const txCapTurn = compact ? 320 : 500;
  const txCapTool = compact ? 180 : 280;
  const swarmBudget = compact ? 1500 : 2800;
  const sibBudget = compact ? 1800 : 3200;
  const paneBudget = compact ? 1100 : 2000;

  // Cap transcript block prioritizing the most recent turns from up to 35 harvested entries
  const txList = Array.isArray(transcriptEntries) ? transcriptEntries : [];
  let transcriptBlock = '(no transcript.jsonl available)';
  if (txList.length > 0) {
    const formatted = txList.map((e) => {
      const role = e.role || 'assistant';
      const at = e.at ? ` @ ${e.at}` : '';
      const capLen = role === 'tool' ? txCapTool : txCapTurn;
      const body = String(e.content || '').trim();
      const clipped = body.length > capLen ? `${body.slice(0, capLen)}...` : body;
      return `[${role}${at}] ${clipped}`;
    });
    const kept = [];
    let chars = 0;
    for (let i = formatted.length - 1; i >= 0; i -= 1) {
      if (chars + formatted[i].length > txBudget && kept.length > 0) break;
      kept.push(formatted[i]);
      chars += formatted[i].length + 5;
    }
    transcriptBlock = kept.reverse().join('\n---\n');
  }

  // Swarm plan + board.jsonl posts (newest prioritized)
  const swarmParts = [];
  if (swarmPlan) {
    swarmParts.push(compact ? String(swarmPlan).slice(0, 400) : swarmPlan);
  }
  if (Array.isArray(swarmPosts) && swarmPosts.length > 0) {
    const postLines = swarmPosts.map((p) => {
      const tag = p.seq != null ? `#${p.seq}` : '#?';
      const tm = p.time ? ` ${p.time}` : '';
      const txt = compact ? String(p.text || '').slice(0, 220) : String(p.text || '');
      return `${tag} [${p.agent}${tm}] ${txt}`;
    });
    const keptPosts = [];
    let pChars = 0;
    for (let i = postLines.length - 1; i >= 0; i -= 1) {
      if (pChars + postLines[i].length > swarmBudget && keptPosts.length > 0) break;
      keptPosts.push(postLines[i]);
      pChars += postLines[i].length + 1;
    }
    swarmParts.push(keptPosts.reverse().join('\n'));
  }
  const swarmBlock = swarmParts.length > 0 ? swarmParts.join('\n\n') : '';

  // Optional brain/*.md artifact info
  let artifactBlock = '';
  if (Array.isArray(artifactFiles) && artifactFiles.length > 0) {
    const parts = [`Brain Markdown Artifacts: ${artifactFiles.join(', ')}`];
    if (!compact && latestArtifact && latestArtifact.name && latestArtifact.content) {
      parts.push(`--- ${latestArtifact.name} (${latestArtifact.sizeBytes}B) ---\n${String(latestArtifact.content).slice(-1200)}`);
    }
    artifactBlock = parts.join('\n');
  }

  // Sibling live training panes
  const cleanTrainTarget = String(trainTarget || '').trim();
  const siblingBlock = Array.isArray(siblingPanes) && siblingPanes.length > 0
    ? siblingPanes
        .map((s) => {
          const isDedicated = Boolean(cleanTrainTarget && s.target === cleanTrainTarget);
          const tag = isDedicated ? ' ★本子任务专属训练窗格' : '';
          return `[Sibling ${s.target}${tag} (${s.tmuxPaneId || ''} cmd=${s.currentCommand})]\n${compact ? String(s.snippet || '').slice(-500) : s.snippet}`;
        })
        .join('\n\n')
        .slice(0, sibBudget)
    : '';

  // Optional strict sub-task scope block (when one supervising AI pane manages multiple independent training tasks)
  const cleanScope = String(taskScope || '').trim();
  const cleanLabel = String(taskLabel || '').trim();
  const cleanGpuHints = Array.isArray(gpuHints)
    ? gpuHints.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0)
    : [];
  const hasSubtaskScope = Boolean(cleanScope || cleanGpuHints.length > 0 || cleanTrainTarget);
  let scopeBlock = '';
  if (hasSubtaskScope) {
    const scopeLines = [
      '=== 0. 当前监控子任务范围（严格隔离：本监工窗格同时管理多路独立训练，本次仅汇报此单个任务） ===',
    ];
    if (cleanLabel) scopeLines.push(`子任务名称: ${cleanLabel}`);
    if (cleanGpuHints.length > 0) {
      scopeLines.push(`专属 GPU 绑定: [${cleanGpuHints.join(', ')}]（gpu_indices 必须仅填此子任务实际使用的 GPU，严禁混入同窗格其他并行训练任务的 GPU）`);
    }
    if (cleanTrainTarget) scopeLines.push(`专属训练窗格: ${cleanTrainTarget}`);
    if (cleanScope) scopeLines.push(`边界说明: ${cleanScope}`);
    scopeLines.push('要求: task_name、summary、gpu_indices、overall_progress_pct、overall_eta_iso、metrics、stages 均只反映当前单个子任务，不要把同窗格其他 GPU/其他架构的训练混入同一卡片或合并 total_steps。');
    scopeBlock = `${scopeLines.join('\n')}\n`;
  }

  // Target pane tail (trimmed of blank lines)
  const cleanPaneLines = stripAnsi(paneCapture)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);
  const paneBlock = cleanPaneLines.slice(compact ? -30 : -55).join('\n').slice(-paneBudget);

  // Extract semantic guidance from custom user prompt without conflicting sentinel instructions
  let guidanceBlock = '';
  if (userPromptText && String(userPromptText).trim()) {
    const trimmed = String(userPromptText)
      .replace(/输出格式硬性要求[\s\S]*$/m, '')
      .replace(/JSON\s*字段模板[\s\S]*$/m, '')
      .trim();
    if (trimmed) {
      guidanceBlock = trimmed.slice(0, compact ? 250 : 450);
    }
  }

  return [
    '重要：所有现场数据已全部内联在下方，严禁调用任何工具（禁止读文件、禁止运行命令、禁止联网搜索），请直接基于给定文本一步输出符合 JSON Schema 的紧凑中文 JSON（不要输出多余解释文本）。',
    '你正在作为目标训练监工 AI 的**只读 Shadow Fork（影子分身）**运行。以下上下文已一次性从远端 Linux GPU 服务器无侵入采集完成（零按键、零写盘）。',
    `当前时间: ${nowIso}`,
    `主机: ${host} | 目标监工窗格: ${target} (${tmuxPaneId || ''}) | Agent: ${agentType} | 工作目录: ${cwd || ''}`,
    badges.length > 0 ? `窗格底部活跃定时/Swarm标签: ${badges.join(' ; ')}` : '',
    '',
    scopeBlock,
    '=== 1. 实时 GPU 与计算进程 ===',
    gpuBlock,
    '',
    siblingBlock ? `=== 2. 同会话训练终端实时输出 (Sibling Panes) ===\n${siblingBlock}\n` : '',
    swarmBlock ? `=== 3. Swarm 计划与最新协作面板 (plan.json & board.jsonl) ===\n${swarmBlock}\n` : '',
    '=== 4. 监工 AI 最近对话记录 (transcript.jsonl) ===',
    transcriptBlock,
    '',
    artifactBlock ? `=== 5. Brain 文档产出 ===\n${artifactBlock}\n` : '',
    '=== 6. 目标监工窗格最近屏幕输出 (tmux capture-pane) ===',
    paneBlock,
    '',
    guidanceBlock ? `=== 用户补充关注点 ===\n${guidanceBlock}\n` : '',
    '影子融合分析规则：',
    '1) **以最新实时证据为准**：将监工对话/Swarm 计划与同会话训练终端实时 iteration/ETA、Swarm 最新进度帖、实时 GPU 进程 cmdline 交叉对齐，给出最准确的 `current_step`、`speed`、`overall_progress_pct` 与 `overall_eta_iso`（ISO8601 +08:00）。',
    '2) **精确匹配 GPU**：仅填入本监工窗格负责任务的 `gpu_indices`（不要混入同机其他任务或其他用户的 GPU）；若上方指定了「当前监控子任务范围 / 专属 GPU 绑定」，必须严格仅汇报该单个子任务的 GPU、进度、指标与阶段，严禁把同窗格负责的其他独立单卡任务合并进来。',
    '3) **完整多阶段流水线**：拆解连贯的 `stages`（done / running / pending / blocked），注明每阶段 `progress_pct`、`start_iso`、`eta_iso`、`duration_hours`、`needs_human_after` 与简洁备注。',
    '4) **人工介入预测**：明确 `human_intervention`（`needed`, `urgency`, `eta_iso`, `eta_window`, `stage_id`, `reason`, `decision_options`）。',
    '5) **自动值守状态**：准确填写 `auto_supervision`（`has_timer_or_cron`, `description`）。',
    '6) **GPU 空闲完成态判定**：若实时 GPU 显示原绑定 GPU 已空闲（利用率 <5%、显存 <1500 MiB 且无活跃训练进程），优先检查终端输出与对话计划判断是否已正常训练结束：仅当 `stages` 中**所有阶段**（包含计划中的 ONNX 导出、全量评测、验收等后续步骤）全部为 `done` 或 `skipped` 时，才可将顶层 `status` 标为 `completed`；若训练已结束（对应阶段标 `done`）但后续导出/评测阶段仍为 `pending`（如等待定时 timer/cron 自动唤醒），顶层 `status` 必须标为 `queued`（并尽量按定时器计划填写该 pending 阶段的 `start_iso` / `eta_iso`，切勿将 `overall_progress_pct` 填为 100），若需人工确认后才继续则标为 `waiting_human`；仅在日志明确出现 Traceback/OOM/异常报错时才标为 `failed`。',
    '7) **严禁填写过期 ETA**：若任务 `status` 为 `running`、`queued` 或 `waiting_human` 且仍有未完成阶段，`overall_eta_iso` 绝对不能填写已结束前期阶段的过去时间；若当前新启动阶段仍在初始化尚未出稳定速度/ETA，或待执行阶段尚未确定完成时间，请将 `overall_eta_iso` 和对应阶段 `eta_iso` 设为 `null`，并在 `overall_eta_range` 说明原因（如「待稳定迭代后更新」或「等待定时评测」）。直接输出紧凑合法 JSON。',
  ].filter((line) => line !== undefined && line !== null).join('\n');
}

/**
 * Build remote Python script for Shadow Fork Read-Only harvest:
 * ZERO keystrokes and ZERO writes on the remote host!
 * Single batched SSH call harvests:
 *  - Target pane `capture-pane -p -S -180`
 *  - Auto-resolved `agy` `conversationId` + `appDataDir` (supporting multi-home `agy2`)
 *  - Last ~35 meaningful `transcript.jsonl` turns (hydrating `truncated_fields` from `transcript_full.jsonl`)
 *  - `.system_generated/swarm/plan.json` + last ~20 posts of `board.jsonl`
 *  - Top-level `brain/<convId>/*.md` filenames + latest `.md` content if <= 3KB
 *  - Sibling non-AI, non-nvitop panes in the SAME tmux session (`capture-pane -p -S -70`)
 */
function buildReadOnlySnapshotScript({ target, tmuxPaneId, conversationId, appDataDir, needGpuFallback }) {
  const cfgB64 = Buffer.from(JSON.stringify({
    target: target || '',
    tmuxPaneId: tmuxPaneId || '',
    conversationId: conversationId || '',
    appDataDir: appDataDir || '',
    needGpuFallback: Boolean(needGpuFallback),
  }), 'utf8').toString('base64');

  return `
python3 - <<'PYEOF'
import base64, glob, json, os, re, subprocess

cfg = json.loads(base64.b64decode("${cfgB64}").decode("utf-8"))

def run_cmd(args, timeout=6):
    try:
        p = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout, p.stderr
    except Exception as e:
        return -1, "", str(e)

rc, out, err = run_cmd([
    "tmux", "list-panes", "-a", "-F",
    "#{pane_id}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_pid}\t#{pane_current_command}\t#{pane_title}\t#{pane_current_path}"
])
if rc != 0:
    print(json.dumps({"found": False, "error": f"tmux list-panes failed: {err.strip() or out.strip()}"}))
    raise SystemExit(0)

all_panes = []
matched = None
by_target = None
for line in out.splitlines():
    cols = line.split("\t")
    if len(cols) < 8:
        continue
    pid_s, sess, widx, pidx, ppid_s, cmd, title, cwd = cols[:8]
    tgt = f"{sess}:{widx}.{pidx}"
    info = {
        "tmuxPaneId": pid_s,
        "target": tgt,
        "session": sess,
        "panePid": int(ppid_s) if ppid_s.isdigit() else None,
        "currentCommand": cmd,
        "title": title,
        "cwd": cwd,
    }
    all_panes.append(info)
    if cfg["tmuxPaneId"] and pid_s == cfg["tmuxPaneId"]:
        matched = info
    if cfg["target"] and tgt == cfg["target"]:
        by_target = info

pane = matched or by_target
if not pane:
    print(json.dumps({"found": False, "error": f"Pane not found: {cfg['tmuxPaneId'] or cfg['target']}"}))
    raise SystemExit(0)

# Resolve agy conversationId & appDataDir
conv_id = cfg["conversationId"] or None
app_dir = cfg["appDataDir"] or None

children_map = {}
try:
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        p = int(entry)
        try:
            with open(f"/proc/{p}/stat", "r", errors="ignore") as f:
                s = f.read()
            rp = s.rfind(")")
            if rp != -1:
                fields = s[rp + 2:].split()
                if len(fields) >= 2:
                    children_map.setdefault(int(fields[1]), []).append(p)
        except Exception:
            continue
except Exception:
    pass

PRESENCE_RE = re.compile(r"^(.*)/presence/([0-9a-fA-F]{8}-[0-9a-fA-F-]{27,})\\.lock$")
CONV_ARG_RE = re.compile(r"(?:--conversation|--resume|-r)(?:=|\\s+)([0-9a-fA-F]{8}-[0-9a-fA-F-]{27,})")

if pane["panePid"] is not None:
    stack = [pane["panePid"]]
    seen = set()
    while stack and len(seen) < 256:
        cur = stack.pop()
        if cur in seen:
            continue
        seen.add(cur)
        for ch in children_map.get(cur, ()):
            if ch not in seen:
                stack.append(ch)
        try:
            cmdline = open(f"/proc/{cur}/cmdline", "rb").read().replace(b"\\x00", b" ").decode("utf-8", "ignore").strip()
        except Exception:
            cmdline = ""
        base_tok = os.path.basename(cmdline.split()[0]) if cmdline else ""
        is_agy = base_tok == "agy" or re.match(r"^agy\\d+$", base_tok) is not None or pane["currentCommand"].lower() == "agy"
        if is_agy:
            try:
                for fd in os.listdir(f"/proc/{cur}/fd"):
                    try:
                        link = os.readlink(f"/proc/{cur}/fd/{fd}")
                        m = PRESENCE_RE.match(link)
                        if m:
                            app_dir = m.group(1)
                            conv_id = m.group(2)
                            break
                    except Exception:
                        continue
            except Exception:
                pass
            if not app_dir:
                try:
                    env_raw = open(f"/proc/{cur}/environ", "rb").read()
                    for part in env_raw.split(b"\\x00"):
                        if part.startswith(b"ANTIGRAVITY_APP_DATA_DIR="):
                            app_dir = part.split(b"=", 1)[1].decode("utf-8", "ignore")
                            break
                        if part.startswith(b"HOME="):
                            h = part.split(b"=", 1)[1].decode("utf-8", "ignore")
                            cand = os.path.join(h, ".gemini", "antigravity-cli")
                            if os.path.isdir(cand):
                                app_dir = cand
                except Exception:
                    pass
        if not conv_id and cmdline:
            mc = CONV_ARG_RE.search(cmdline)
            if mc:
                conv_id = mc.group(1)

if not conv_id and pane["title"]:
    mt = CONV_ARG_RE.search(pane["title"])
    if mt:
        conv_id = mt.group(1)

def read_tail_lines(fpath, max_bytes):
    if not fpath or not os.path.isfile(fpath):
        return []
    size = os.path.getsize(fpath)
    read_from = max(0, size - max_bytes)
    with open(fpath, "rb") as f:
        f.seek(read_from)
        raw = f.read().decode("utf-8", "ignore")
    lines = raw.splitlines()
    if read_from > 0 and lines:
        lines = lines[1:]
    return lines

transcript_entries = []
swarm_plan_raw = ""
swarm_board_lines = []
artifact_files = []
latest_artifact = None

if conv_id:
    candidates = []
    if app_dir:
        candidates.append(app_dir)
    candidates.append(os.path.expanduser("~/.gemini/antigravity-cli"))
    for extra in sorted(glob.glob(os.path.expanduser("~/.agy*-home/.gemini/antigravity-cli"))):
        candidates.append(extra)
    brain_dir = None
    for base in candidates:
        bdir = os.path.join(base, "brain", conv_id)
        if os.path.isdir(bdir):
            brain_dir = bdir
            app_dir = base
            break

    if brain_dir:
        # (a) transcript.jsonl (last ~35 meaningful turns, hydrating truncated_fields from transcript_full.jsonl)
        tp = os.path.join(brain_dir, ".system_generated", "logs", "transcript.jsonl")
        tfp = os.path.join(brain_dir, ".system_generated", "logs", "transcript_full.jsonl")
        if os.path.isfile(tp):
            try:
                raw_tx_lines = read_tail_lines(tp, 524288)
                parsed_raw = []
                for line in raw_tx_lines:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        d = json.loads(line)
                    except Exception:
                        continue
                    src = str(d.get("source") or "").upper()
                    typ = str(d.get("type") or "").upper()
                    content = d.get("content")
                    if not isinstance(content, str) or not content.strip():
                        continue
                    is_turn = typ in ("PLANNER_RESPONSE", "USER_INPUT") or src in ("USER_EXPLICIT", "USER")
                    is_useful_tool = typ == "GENERIC" and any(
                        k in content for k in ("iter", "ETA", "model_", "CUDA", "GPU", "reward", "Stage", "update", "train.py", "checkpoint")
                    )
                    if is_turn or is_useful_tool:
                        parsed_raw.append((d, is_turn))
                selected_raw = parsed_raw[-35:]

                # Hydrate truncated content fields from transcript_full.jsonl for kept entries
                need_steps = set()
                for d, _ in selected_raw:
                    tf = d.get("truncated_fields")
                    if isinstance(tf, list) and "content" in tf and isinstance(d.get("step_index"), int):
                        need_steps.add(d["step_index"])
                full_map = {}
                if need_steps and os.path.isfile(tfp):
                    for fline in read_tail_lines(tfp, 1048576):
                        fline = fline.strip()
                        if not fline:
                            continue
                        try:
                            fd = json.loads(fline)
                        except Exception:
                            continue
                        si = fd.get("step_index")
                        if isinstance(si, int) and si in need_steps and isinstance(fd.get("content"), str):
                            full_map[si] = fd["content"]

                total_tx_chars = 0
                capped_entries = []
                for d, is_turn in reversed(selected_raw):
                    src = str(d.get("source") or "").upper()
                    typ = str(d.get("type") or "").upper()
                    si = d.get("step_index")
                    body = full_map.get(si, d.get("content") or "")
                    role = "user" if ("USER" in src or typ == "USER_INPUT") else ("assistant" if is_turn else "tool")
                    limit = 1100 if is_turn else 450
                    clipped = body[:limit]
                    if total_tx_chars + len(clipped) > 18000 and capped_entries:
                        break
                    total_tx_chars += len(clipped)
                    capped_entries.append({
                        "step": si,
                        "role": role,
                        "at": d.get("created_at"),
                        "content": clipped,
                    })
                transcript_entries = list(reversed(capped_entries))
            except Exception:
                transcript_entries = []

        # (b) Swarm state: plan.json + last ~20 posts of board.jsonl
        swarm_dir = os.path.join(brain_dir, ".system_generated", "swarm")
        if os.path.isdir(swarm_dir):
            plan_path = os.path.join(swarm_dir, "plan.json")
            if os.path.isfile(plan_path):
                try:
                    with open(plan_path, "r", encoding="utf-8", errors="ignore") as f:
                        swarm_plan_raw = f.read(4096)
                except Exception:
                    swarm_plan_raw = ""
            board_path = os.path.join(swarm_dir, "board.jsonl")
            if os.path.isfile(board_path):
                try:
                    b_lines = [l for l in read_tail_lines(board_path, 131072) if l.strip()]
                    swarm_board_lines = b_lines[-25:]
                except Exception:
                    swarm_board_lines = []

        # (c) Top-level brain/<convId>/*.md artifacts + content of newest if <= 3KB
        try:
            md_files = []
            for name in os.listdir(brain_dir):
                if not name.endswith(".md"):
                    continue
                fp = os.path.join(brain_dir, name)
                if os.path.isfile(fp):
                    st = os.stat(fp)
                    md_files.append((st.st_mtime, st.st_size, name, fp))
            md_files.sort(key=lambda x: x[0], reverse=True)
            artifact_files = [x[2] for x in md_files[:10]]
            if md_files:
                _, fsize, fname, fpath = md_files[0]
                if fsize <= 3072:
                    with open(fpath, "r", encoding="utf-8", errors="ignore") as f:
                        latest_artifact = {
                            "name": fname,
                            "sizeBytes": fsize,
                            "content": f.read(3072),
                        }
        except Exception:
            pass

# Target pane scrollback
_, pane_cap, _ = run_cmd(["tmux", "capture-pane", "-p", "-S", "-180", "-t", pane["tmuxPaneId"]], timeout=5)

# Sibling non-AI, non-nvitop panes in the SAME tmux session
EXCLUDED_SIB = {"agy", "codex", "opencode", "claude", "gemini", "dsh-tui", "nvitop", "nvtop", "htop", "btop", "top", "clash-verge-tui"}
sibling_candidates = []
for sp in all_panes:
    if sp["session"] != pane["session"] or sp["tmuxPaneId"] == pane["tmuxPaneId"]:
        continue
    scmd = (sp["currentCommand"] or "").strip().lower()
    stitle = (sp["title"] or "").strip()
    if scmd in EXCLUDED_SIB or re.match(r"^agy\\d*$", scmd) or stitle.startswith("OC |") or stitle.startswith("✦") or stitle.lower() in ("nvitop", "nvtop"):
        continue
    if len(sibling_candidates) >= 10:
        break
    rc_s, sib_cap, _ = run_cmd(["tmux", "capture-pane", "-p", "-S", "-70", "-t", sp["tmuxPaneId"]], timeout=3)
    if rc_s == 0 and sib_cap.strip():
        sibling_candidates.append({
            "tmuxPaneId": sp["tmuxPaneId"],
            "target": sp["target"],
            "currentCommand": sp["currentCommand"],
            "title": sp["title"],
            "capture": sib_cap[-5000:],
        })

gpu_summary = ""
if cfg["needGpuFallback"]:
    rc_g, g_out, _ = run_cmd([
        "nvidia-smi",
        "--query-gpu=index,utilization.gpu,memory.used,memory.total,temperature.gpu",
        "--format=csv,noheader,nounits"
    ], timeout=5)
    if rc_g == 0:
        gpu_summary = g_out.strip()

print(json.dumps({
    "found": True,
    "pane": pane,
    "conversationId": conv_id,
    "appDataDir": app_dir,
    "paneCapture": pane_cap,
    "transcriptEntries": transcript_entries,
    "swarmPlanRaw": swarm_plan_raw,
    "swarmBoardLines": swarm_board_lines,
    "artifactFiles": artifact_files,
    "latestArtifact": latest_artifact,
    "siblingCandidates": sibling_candidates,
    "gpuSummaryFallback": gpu_summary,
}, ensure_ascii=False))
PYEOF
`;
}

/**
 * Spawn local headless `agy --output-format json --json-schema <path> --disable-slash-commands ... -p <prompt>`
 * in os.tmpdir(), serialized through a concurrency semaphore (measuring timeout AFTER acquiring a slot!).
 * Retries once without `--model` (with `--effort low`) if the model alias is rejected.
 */
async function runLocalHeadlessAgy(
  analysisPrompt,
  { schemaObj = REPORT_JSON_SCHEMA, timeoutMs = 55_000, model = DEFAULT_READONLY_MODEL } = {},
) {
  await acquireLocalAgySlot();
  const schemaPath = path.join(
    os.tmpdir(),
    `trainmon_schema_${process.pid}_${crypto.randomBytes(4).toString('hex')}.json`,
  );

  try {
    fs.writeFileSync(schemaPath, JSON.stringify(schemaObj), 'utf8');

    const execOnce = (modelName, perTryTimeoutMs) => new Promise((resolve, reject) => {
      const effectiveTryMs = Math.max(15_000, Number(perTryTimeoutMs) || 55_000);
      const printSec = Math.max(12, Math.min(75, Math.floor(effectiveTryMs / 1000) - 4));
      const args = [
        '--output-format', 'json',
        '--json-schema', schemaPath,
        '--disable-slash-commands',
        '--print-timeout', `${printSec}s`,
      ];
      if (modelName) {
        args.push('--model', modelName);
        // Only pass --effort low when model name doesn't already bake in an effort suffix (e.g. -low/-medium/-high)
        if (!/-(?:none|low|medium|high|xhigh|max)$/i.test(modelName)) {
          args.push('--effort', 'low');
        }
      } else {
        args.push('--effort', 'low');
      }
      args.push('-p', analysisPrompt);

      const child = spawn('agy', args, {
        cwd: os.tmpdir(),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });

      const outChunks = [];
      const errChunks = [];
      let settled = false;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, 1500).unref?.();
      }, effectiveTryMs);
      timer.unref?.();

      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(val);
      };

      child.stdout.on('data', (c) => outChunks.push(c));
      child.stderr.on('data', (c) => errChunks.push(c));
      child.on('error', (err) => finish(err));
      child.on('close', (code) => {
        const stdout = Buffer.concat(outChunks).toString('utf8');
        const stderr = Buffer.concat(errChunks).toString('utf8');
        if (timedOut) {
          finish(new Error(`Local agy --print timed out after ${effectiveTryMs}ms`));
          return;
        }
        finish(null, { code: code ?? 1, stdout, stderr, model: modelName || 'default' });
      });
    });

    let res = await execOnce(model, timeoutMs);
    const combinedErr = `${res.stderr}\n${res.stdout}`;
    if (res.code !== 0 && /invalid model selection/i.test(combinedErr) && model) {
      // Retry once without --model (with --effort low) using user's configured default model
      res = await execOnce(null, Math.max(25_000, Math.floor(timeoutMs * 0.85)));
    }
    return res;
  } finally {
    try {
      fs.unlinkSync(schemaPath);
    } catch {
      // ignore
    }
    releaseLocalAgySlot();
  }
}

/**
 * Parse duration mentions like `33h 45m`, `8h04m`, `01:44:51`, `3.5 小时`, `18 分钟`, `明天早上 08:00` into an ETA ISO string.
 */
function inferEtaFromText(text, nowMs) {
  const src = String(text || '');
  // 1. Explicit ETA HH:MM:SS (e.g. RSL-RL "ETA: 10:35:38")
  const hmsMatches = [...src.matchAll(/ETA\s*:\s*(\d{1,3}):(\d{2}):(\d{2})/gi)];
  if (hmsMatches.length > 0) {
    const m = hmsMatches[hmsMatches.length - 1];
    const hours = Number(m[1]) || 0;
    const mins = Number(m[2]) || 0;
    const secs = Number(m[3]) || 0;
    const totalSec = hours * 3600 + mins * 60 + secs;
    if (totalSec > 0) {
      return {
        etaIso: formatLocalIso(new Date(nowMs + totalSec * 1000)),
        etaRange: `约 ${hours}h ${mins}m`,
        durationHours: Math.round((totalSec / 3600) * 100) / 100,
      };
    }
  }

  // 2. Explicit ETA Xh Ym (e.g. "ETA 33h 45m", "ETA ~8h04m")
  const hmMatches = [...src.matchAll(/ETA[^0-9\n]{0,8}(\d+(?:\.\d+)?)\s*h(?:ours?|小时)?\s*(?:(\d+)\s*m(?:in)?)?/gi)];
  if (hmMatches.length > 0) {
    const m = hmMatches[hmMatches.length - 1];
    const hours = Number(m[1]) || 0;
    const mins = Number(m[2]) || 0;
    if (hours > 0 || mins > 0) {
      const etaMs = nowMs + (hours * 60 + mins) * 60_000;
      return {
        etaIso: formatLocalIso(new Date(etaMs)),
        etaRange: `约 ${hours}h${mins > 0 ? ` ${mins}m` : ''}`,
        durationHours: Math.round((hours + mins / 60) * 100) / 100,
      };
    }
  }

  // 3. Chinese "约 3.5 小时" / "剩余 2.5 小时"
  const chHours = [...src.matchAll(/(?:约|剩余|预计|耗时)\s*~?\s*(\d+(?:\.\d+)?)\s*小时/g)];
  if (chHours.length > 0) {
    const hours = Number(chHours[chHours.length - 1][1]);
    if (Number.isFinite(hours) && hours > 0) {
      return {
        etaIso: formatLocalIso(new Date(nowMs + hours * 3600_000)),
        etaRange: `约 ${hours} 小时`,
        durationHours: Math.round(hours * 100) / 100,
      };
    }
  }

  // 4. Chinese "约 18 分钟"
  const chMins = [...src.matchAll(/(?:约|剩余|预计)\s*~?\s*(\d+)\s*分钟/g)];
  if (chMins.length > 0) {
    const mins = Number(chMins[chMins.length - 1][1]);
    if (Number.isFinite(mins) && mins > 0) {
      return {
        etaIso: formatLocalIso(new Date(nowMs + mins * 60_000)),
        etaRange: `约 ${mins} 分钟`,
        durationHours: Math.round((mins / 60) * 100) / 100,
      };
    }
  }

  // 5. Tomorrow clock time like "明天早上 08:00 – 09:00"
  const tomorrowClock = src.match(/明天(?:早上|上午|凌晨)?\s*(\d{1,2}):(\d{2})(?:\s*[–\-~至到]\s*(\d{1,2}):(\d{2}))?/);
  if (tomorrowClock) {
    const d = new Date(nowMs);
    d.setDate(d.getDate() + 1);
    d.setHours(Number(tomorrowClock[1]), Number(tomorrowClock[2]), 0, 0);
    return {
      etaIso: formatLocalIso(d),
      etaRange: tomorrowClock[0],
      durationHours: Math.max(0.1, Math.round(((d.getTime() - nowMs) / 3600_000) * 100) / 100),
    };
  }

  return { etaIso: null, etaRange: null, durationHours: null };
}

/**
 * Deterministic heuristic fallback extractor over pane scrollback, recent transcript entries,
 * Swarm posts, sibling training panes, badges, and live GPU context so Shadow Fork ALWAYS returns valid data.
 */
export function heuristicExtractReport({
  host = '',
  target = '',
  cwd = '',
  title = '',
  paneText = '',
  transcriptEntries = [],
  swarmPosts = [],
  siblingPanes = [],
  gpuContext = [],
  badges = [],
  nowIso = formatLocalIso(),
  fallbackReason = '',
  taskLabel = '',
  gpuHints = [],
} = {}) {
  const nowMs = Date.parse(nowIso) || Date.now();
  const cleanPane = stripAnsi(paneText);
  const transcriptBlob = (Array.isArray(transcriptEntries) ? transcriptEntries : [])
    .map((e) => (typeof e === 'string' ? e : e?.content || ''))
    .join('\n');
  const swarmBlob = (Array.isArray(swarmPosts) ? swarmPosts : [])
    .map((p) => (typeof p === 'string' ? p : p?.text || ''))
    .join('\n');
  const siblingBlob = (Array.isArray(siblingPanes) ? siblingPanes : [])
    .map((s) => (typeof s === 'string' ? s : s?.snippet || ''))
    .join('\n');
  const combined = `${transcriptBlob}\n${swarmBlob}\n${cleanPane}\n${siblingBlob}`;

  // 1. Project & task name
  const project = cwd ? path.basename(cwd.replace(/\/+$/, '')) : '';
  let taskName = '';
  const taskFlagMatch = combined.match(/--task\s+([a-zA-Z0-9._-]+)/);
  const runNameMatch = combined.match(/--run[_-]name\s+([a-zA-Z0-9._-]+)/);
  if (runNameMatch) {
    taskName = runNameMatch[1] || runNameMatch[0];
  } else if (taskFlagMatch) {
    taskName = taskFlagMatch[1];
  } else if (title && !/^agy\d*\b/i.test(title.trim())) {
    taskName = title.trim().slice(0, 80);
  } else {
    taskName = project ? `${project} (${target})` : `${host} ${target}`.trim();
  }

  // 2. Step / iteration progress (prefer last occurrence — most recent!)
  let currentStep = null;
  let totalSteps = null;
  let unit = 'iter';
  let progressPct = null;

  const iterMatches = [
    ...combined.matchAll(/(?:Learning\s+iteration|iter(?:ation)?|step|epoch)\s*[:=#]?\s*(\d+)\s*\/\s*(\d+)/gi),
  ];
  if (iterMatches.length > 0) {
    const last = iterMatches[iterMatches.length - 1];
    currentStep = Number(last[1]);
    totalSteps = Number(last[2]);
    if (totalSteps > 0) {
      progressPct = Math.round((currentStep / totalSteps) * 1000) / 10;
    }
  } else {
    // Pattern like "u=1478/1700" or "1250→1700u"
    const uRatio = [...combined.matchAll(/\bu\s*=\s*(\d+)\s*\/\s*(\d+)\b/gi)];
    if (uRatio.length > 0) {
      const last = uRatio[uRatio.length - 1];
      currentStep = Number(last[1]);
      totalSteps = Number(last[2]);
      unit = 'update';
      if (totalSteps > 0) {
        progressPct = Math.round((currentStep / totalSteps) * 1000) / 10;
      }
    } else {
      const arrowMatch = [...combined.matchAll(/(\d+)\s*[→\->]+\s*(\d+)\s*u\b/g)];
      if (arrowMatch.length > 0) {
        const last = arrowMatch[arrowMatch.length - 1];
        currentStep = Number(last[1]);
        totalSteps = Number(last[2]);
        unit = 'update';
        if (totalSteps > 0) {
          progressPct = Math.round((currentStep / totalSteps) * 1000) / 10;
        }
      } else {
        const bareRatio = [...combined.matchAll(/[（(](\d{2,6})\s*\/\s*(\d{3,6})[，,）)]/g)];
        if (bareRatio.length > 0) {
          const last = bareRatio[bareRatio.length - 1];
          currentStep = Number(last[1]);
          totalSteps = Number(last[2]);
          if (totalSteps > 0) {
            progressPct = Math.round((currentStep / totalSteps) * 1000) / 10;
          }
        }
      }
    }
  }

  if (progressPct === null) {
    const pctMatches = [...combined.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)];
    if (pctMatches.length > 0) {
      const val = Number(pctMatches[pctMatches.length - 1][1]);
      if (val >= 0 && val <= 100) progressPct = val;
    }
  }

  // 3. Speed & key metric
  const speedMatches = [...combined.matchAll(/(\d+(?:\.\d+)?\s*s\/(?:iter|u)|\d+(?:\.\d+)?k?\s*steps\/s|Iteration\s+time:\s*\d+(?:\.\d+)?s)/gi)];
  const speed = speedMatches.length > 0 ? speedMatches[speedMatches.length - 1][1] : null;

  const keyMetricParts = [];
  const rewardMatches = [...combined.matchAll(/Mean\s+reward\s*[=:]\s*([+-]?\d+(?:\.\d+)?)/gi)];
  if (rewardMatches.length > 0) keyMetricParts.push(`Mean reward=${rewardMatches[rewardMatches.length - 1][1]}`);
  const nonFiniteMatches = [...combined.matchAll(/non_finite\s*[=:]\s*([0-9.]+)/gi)];
  if (nonFiniteMatches.length > 0) keyMetricParts.push(`non_finite=${nonFiniteMatches[nonFiniteMatches.length - 1][1]}`);
  const keyMetric = keyMetricParts.length > 0 ? keyMetricParts.join(', ') : null;

  // 4. GPU indices (prefer explicit gpuHints if scoped, else extract from explicit CUDA/GPU mentions)
  const validGpuIds = new Set(
    Array.isArray(gpuContext) ? gpuContext.map((g) => Number(g.index)).filter(Number.isInteger) : [],
  );
  const cleanHints = Array.isArray(gpuHints)
    ? gpuHints.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n < 16)
    : [];
  let gpuIndices;
  if (cleanHints.length > 0) {
    gpuIndices = Array.from(new Set(cleanHints)).sort((a, b) => a - b);
  } else {
    const gpuSet = new Set();
    const recentSnippet = `${cleanPane.slice(-3000)}\n${swarmBlob.slice(-1500)}`;
    for (const m of recentSnippet.matchAll(/(?:CUDA_VISIBLE_DEVICES\s*=\s*|CUDA\s+|GPU\s*)(\d+(?:\s*,\s*\d+)*)/gi)) {
      for (const numStr of m[1].split(',')) {
        const n = Number(numStr.trim());
        if (Number.isInteger(n) && n >= 0 && n < 16) {
          if (validGpuIds.size === 0 || validGpuIds.has(n)) gpuSet.add(n);
        }
      }
    }
    if (gpuSet.size === 0 && Array.isArray(gpuContext) && gpuContext.length === 1 && gpuContext[0].utilPct > 5) {
      gpuSet.add(Number(gpuContext[0].index));
    }
    gpuIndices = Array.from(gpuSet).sort((a, b) => a - b);
  }

  // 5. ETA estimation
  const etaInfo = inferEtaFromText(combined.slice(-5000), nowMs);

  // 6. Auto-supervision badges (cron / timer / active swarm)
  const badgeList = Array.isArray(badges) ? badges : [];
  const activeTimerCronBadge = badgeList.find((b) => /\b(cron|timer)\b/i.test(b) && !/\bDone\b/i.test(b));
  const activeSwarmBadge = badgeList.find((b) => /\b(swarm|agent)\b/i.test(b) && !/\bDone\b/i.test(b));
  const anyBadge = activeTimerCronBadge || activeSwarmBadge || badgeList.find((b) => /\b(cron|timer|swarm|agent)\b/i.test(b));
  const textCronMatch = combined.match(/(?:每\s*\d*\s*小时(?:巡检|值守)|cron\s*\([^)]+\)|\d+\s*[hm]\s*timer|已设定\s*\d+\s*分钟后)/i);
  const hasTimerOrCron = Boolean(activeTimerCronBadge || activeSwarmBadge || textCronMatch);
  const autoDesc = activeTimerCronBadge
    || activeSwarmBadge
    || (textCronMatch ? textCronMatch[0] : (anyBadge || ''));

  // 7. Status & Human intervention detection
  const paneRegions = splitAgyScreenRegions(cleanPane);
  const contentOnlyPane = paneRegions.hasPromptBox ? paneRegions.contentLines.join('\n') : cleanPane;
  const recentTail = contentOnlyPane.slice(-1800);
  let status = 'running';
  if (/训练(?:已)?完成|全部完成|已完成\s*commit|已推送/i.test(recentTail) && !/继续.*(?:巡检|值守|训练|running)/i.test(recentTail)) {
    status = 'completed';
  } else if (/OOM|CUDA out of memory|NaN\s*崩溃|异常终止|训练失败/i.test(recentTail)) {
    status = 'failed';
  } else if (/等待人工|需要人工|请确认|请选择方案|请拍板/i.test(recentTail)) {
    status = 'waiting_human';
  } else if (currentStep === null && !hasTimerOrCron && gpuIndices.length === 0) {
    status = 'idle';
  }

  const hiNeeded = status === 'waiting_human' || status === 'failed'
    || /需(?:要)?人工|等待确认|请决定|终审/i.test(recentTail);

  // 8. Stages synthesis
  const stageNames = [];
  for (const m of combined.slice(-5000).matchAll(/\b(Stage\s*\d+[A-Za-z]?)\b/gi)) {
    const norm = m[1].replace(/\s+/g, ' ');
    if (!stageNames.includes(norm)) stageNames.push(norm);
  }
  const stages = stageNames.length > 0
    ? stageNames.map((name, idx) => {
        const isLast = idx === stageNames.length - 1;
        const stStatus = status === 'completed'
          ? 'done'
          : (isLast ? (status === 'failed' ? 'failed' : 'running') : 'done');
        return {
          id: `stage-${idx + 1}`,
          name,
          status: stStatus,
          progress_pct: stStatus === 'done' ? 100 : progressPct,
          start_iso: null,
          eta_iso: isLast ? etaInfo.etaIso : null,
          duration_hours: isLast ? etaInfo.durationHours : null,
          needs_human_after: isLast && hiNeeded,
          note: isLast ? (keyMetric || '') : '',
        };
      })
    : [
        {
          id: 'stage-1',
          name: taskName || '当前训练阶段',
          status: status === 'completed' ? 'done' : (status === 'failed' ? 'failed' : 'running'),
          progress_pct: status === 'completed' ? 100 : progressPct,
          start_iso: null,
          eta_iso: etaInfo.etaIso,
          duration_hours: etaInfo.durationHours,
          needs_human_after: hiNeeded,
          note: keyMetric || '',
        },
      ];

  // Build concise summary from the last few meaningful lines of pane content (above input box)
  const meaningLines = contentOnlyPane
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 6 && !/^[─━═\-]+$/.test(l) && !/^(-- INSERT --|\? for shortcuts|>|● Ran\b|● Used\b|○ Thought\b)/.test(l));
  const summaryTail = meaningLines.slice(-4).join(' ').slice(0, 240);

  return {
    schema_version: 1,
    reported_at: nowIso,
    task_name: String(taskLabel || '').trim() || taskName,
    project,
    status,
    summary: summaryTail || `影子只读启发式提取 (${host} ${target})`,
    gpu_indices: gpuIndices,
    overall_progress_pct: status === 'completed' ? 100 : progressPct,
    overall_eta_iso: etaInfo.etaIso,
    overall_eta_range: etaInfo.etaRange,
    confidence: 'low',
    metrics: {
      current_step: currentStep,
      total_steps: totalSteps,
      unit: currentStep !== null ? unit : null,
      speed,
      key_metric: keyMetric,
    },
    stages,
    human_intervention: {
      needed: hiNeeded,
      urgency: hiNeeded ? (status === 'waiting_human' || status === 'failed' ? 'now' : 'upcoming') : 'none',
      eta_iso: hiNeeded ? etaInfo.etaIso : null,
      eta_window: hiNeeded ? etaInfo.etaRange : null,
      stage_id: hiNeeded && stages.length > 0 ? stages[stages.length - 1].id : null,
      reason: hiNeeded ? '只读文本中检测到人工确认/异常关键词，建议人工复核或确认细节' : '',
      decision_options: hiNeeded ? ['打开 tmux 查看日志', '按需直问主 AI 获取细节'] : [],
    },
    auto_supervision: {
      has_timer_or_cron: hasTimerOrCron,
      description: autoDesc,
    },
    risks_or_notes: fallbackReason
      ? `由 Shadow Fork 启发式规则提取（本地 AI 解析回退原因: ${fallbackReason}）`
      : '由 Shadow Fork 启发式规则提取（零按键、零远端写入）',
  };
}

/**
 * Format compact GPU context block for the local headless Shadow Fork analysis prompt.
 */
function formatGpuContextForPrompt(gpuContext, gpuSummaryFallback) {
  if (Array.isArray(gpuContext) && gpuContext.length > 0) {
    return gpuContext.map((g) => {
      const procs = (g.processes || [])
        .map((p) => `pid=${p.pid} user=${p.user} mem=${p.memMiB}MiB etime=${p.etime} cmd=${String(p.cmd || '').slice(0, 140)}`)
        .join(' | ');
      return `GPU ${g.index}: ${g.name} util=${g.utilPct}% mem=${g.memUsedMiB}/${g.memTotalMiB}MiB temp=${g.tempC ?? '?'}C${procs ? ` :: ${procs}` : ''}`;
    }).join('\n');
  }
  if (gpuSummaryFallback) {
    return gpuSummaryFallback;
  }
  return '(no GPU telemetry provided)';
}

/**
 * Shadow Fork Zero-Pollution Analyst (`mode: "readonly"`):
 * Sends ZERO keystrokes and performs ZERO writes on the remote host.
 * Single batched SSH harvest collects:
 *   - Target pane scrollback (`capture-pane -S -180`) + badges
 *   - `agy` `transcript.jsonl` (last ~35 turns, hydrated from `transcript_full.jsonl`)
 *   - `swarm/plan.json` + last ~20 posts of `swarm/board.jsonl`
 *   - Top-level `brain/<convId>/*.md` artifact summary
 *   - Sibling training panes in the same tmux session (`docker`/`python`/`bash` stdout)
 *   - Live GPU & compute process telemetry
 * Fuses everything into local headless `agy --output-format json --json-schema` (with default-model retry
 * and deterministic heuristic fallback) and returns `meta` recording harvested context sources.
 */
export async function queryPaneReadOnly({
  host,
  target,
  tmuxPaneId,
  agentType = 'unknown',
  conversationId = null,
  appDataDir = null,
  gpuContext = [],
  promptText = '',
  taskLabel = '',
  taskScope = '',
  gpuHints = [],
  trainTarget = '',
  controlDir,
  timeoutMs = DEFAULT_READONLY_TIMEOUT_MS,
  onProgress,
  _execSsh = sshExec,
  _runLocalAgy = runLocalHeadlessAgy,
} = {}) {
  const startMs = Date.now();
  const startedAt = formatLocalIso(new Date(startMs));
  const deadline = startMs + Math.max(15_000, Number(timeoutMs) || DEFAULT_READONLY_TIMEOUT_MS);
  const tracker = createTraceTracker(onProgress);

  const makeFailure = (error, rawText = '', meta = null) => ({
    ok: false,
    mode: 'readonly',
    rawText,
    parsed: null,
    error: String(error || 'Shadow Fork read-only query failed'),
    meta: meta || buildShadowForkMeta({ trace: tracker.getTrace() }),
    startedAt,
    finishedAt: formatLocalIso(),
    durationMs: Math.max(0, Date.now() - startMs),
  });

  try {
    if (!host) return makeFailure('host is required');
    if (!tmuxPaneId && !target) return makeFailure('tmuxPaneId or target is required');

    // 1. Rich single-SSH read-only Shadow Fork harvest
    tracker.start(
      'ssh_harvest',
      'SSH 只读采集远端上下文',
      `零侵入采集 ${host} (${target || tmuxPaneId}) 窗格、对话、Swarm 与训练终端`,
      '影子采集：对话记录 / Swarm 面板 / 同会话训练终端（零侵入）...',
    );

    const snapRes = await _execSsh(
      host,
      buildReadOnlySnapshotScript({
        target,
        tmuxPaneId,
        conversationId,
        appDataDir,
        needGpuFallback: !Array.isArray(gpuContext) || gpuContext.length === 0,
      }),
      { controlDir, timeoutMs: Math.min(20_000, Math.max(5000, deadline - Date.now())) },
    );
    const snap = parseRemoteJsonStdout(snapRes.stdout);
    if (!snap?.found) {
      const errMsg = snap?.error || `Pane not found on ${host}: ${tmuxPaneId || target}`;
      tracker.finish('ssh_harvest', { status: 'error', detail: errMsg, stepText: errMsg });
      return makeFailure(errMsg);
    }

    const paneInfo = snap.pane || {};
    const paneCapture = String(snap.paneCapture || '');
    const transcriptEntries = Array.isArray(snap.transcriptEntries) ? snap.transcriptEntries : [];
    const swarmPlan = parseSwarmPlan(snap.swarmPlanRaw || '');
    const { posts: swarmPosts } = parseSwarmBoard(snap.swarmBoardLines || [], { maxPosts: 20 });
    const artifactFiles = Array.isArray(snap.artifactFiles) ? snap.artifactFiles : [];
    const latestArtifact = snap.latestArtifact || null;
    const { selected: siblingPanes, paneTargets: siblingTargets } = selectRelevantSiblingPanes(
      snap.siblingCandidates || [],
      {
        targetPaneId: paneInfo.tmuxPaneId || tmuxPaneId || '',
        preferredTarget: trainTarget || '',
        maxPanes: 4,
        maxLinesPerPane: 25,
        maxTotalChars: 6000,
      },
    );

    const effectiveAgent = (agentType && agentType !== 'unknown')
      ? agentType
      : (String(paneInfo.currentCommand || '').toLowerCase() === 'agy' || snap.conversationId ? 'agy' : 'shell');
    const paneAnalysis = analyzePaneOutput(paneCapture, { agentType: effectiveAgent });
    const hasGpu = (Array.isArray(gpuContext) && gpuContext.length > 0) || Boolean(snap.gpuSummaryFallback);
    const gpuCount = Array.isArray(gpuContext) && gpuContext.length > 0
      ? gpuContext.length
      : (snap.gpuSummaryFallback ? snap.gpuSummaryFallback.split('\n').filter(Boolean).length : 0);

    const harvestDetail = `对话 ${transcriptEntries.length} 条 · Swarm ${swarmPosts.length} 帖 · 训练终端 ${siblingTargets.length} 路 · GPU ${gpuCount} 卡`;
    const harvestItems = buildHarvestTraceItems({
      target: paneInfo.target || target,
      paneCapture,
      conversationId: snap.conversationId || conversationId,
      transcriptTurns: transcriptEntries.length,
      swarmPlan,
      swarmPosts,
      siblingPanes,
      artifactFiles,
      gpuContext,
    });
    tracker.finish('ssh_harvest', {
      status: 'done',
      detail: harvestDetail,
      items: harvestItems,
    });

    // 2. Build fused Shadow Fork prompt (~12-15 KB crisp budget; compact ~7-8 KB ready for retry)
    const fuseStartMs = Date.now();
    const nowIso = formatLocalIso();
    const promptCtx = {
      nowIso,
      host,
      target: paneInfo.target || target,
      tmuxPaneId: paneInfo.tmuxPaneId || tmuxPaneId || '',
      agentType: effectiveAgent,
      cwd: paneInfo.cwd || '',
      badges: paneAnalysis.badges,
      gpuContext,
      gpuSummaryFallback: snap.gpuSummaryFallback || '',
      transcriptEntries,
      swarmPlan,
      swarmPosts,
      artifactFiles,
      latestArtifact,
      siblingPanes,
      paneCapture,
      userPromptText: promptText,
      taskLabel,
      taskScope,
      gpuHints,
      trainTarget,
    };
    const analysisPrompt = formatShadowForkPrompt({ ...promptCtx, compact: false });
    const promptKB = (Buffer.byteLength(analysisPrompt, 'utf8') / 1024).toFixed(1);
    const targetModelLabel = DEFAULT_READONLY_MODEL || 'default';
    tracker.start(
      'prompt_fuse',
      '融合上下文与构造 Schema Prompt',
      `总输入 ~${promptKB} KB · 严格 JSON Schema 约束 · 目标模型 ${targetModelLabel}`,
      `已融合上下文 (~${promptKB} KB)，准备启动影子推理...`,
    );
    tracker.finish('prompt_fuse', {
      status: 'done',
      durationMs: Math.max(1, Date.now() - fuseStartMs),
      detail: `总输入 ~${promptKB} KB · 严格 JSON Schema 约束 · 目标模型 ${targetModelLabel}`,
    });

    const baseMetaArgs = {
      hasPane: paneCapture.trim().length > 0,
      transcriptTurns: transcriptEntries.length,
      swarmPlan,
      swarmPosts: swarmPosts.length,
      siblingPanes: siblingTargets,
      hasGpu,
    };

    // 3. Invoke local headless `agy --print --output-format json --json-schema`
    //    (serialized via concurrency semaphore; retries once with compact prompt on timeout/transient failure)
    const remainingForAgy = Math.max(15_000, Math.min(95_000, deadline - Date.now() - 2000));
    let agyRawText = '';
    let agyFallbackReason = '';

    const sourceLabels = [];
    if (transcriptEntries.length > 0) sourceLabels.push(`对话 ${transcriptEntries.length} 条`);
    if (swarmPosts.length > 0) sourceLabels.push(`Swarm ${swarmPosts.length} 帖`);
    if (siblingTargets.length > 0) sourceLabels.push(`训练终端 ${siblingTargets.length} 路`);
    const runningStepText = `Shadow Fork 本地融合分析中${sourceLabels.length ? `（${sourceLabels.join(' · ')}）` : ''}...`;

    tracker.start(
      'sidecar_infer',
      '本地无头 agy 影子推理',
      `正在调用 ${targetModelLabel} 推理多阶段进度、ETA 与人工介入节点...`,
      runningStepText,
    );

    const tryParseAgyResult = (agyRes) => {
      const rawOut = String(agyRes?.stdout || '').trim();
      let usedModel = agyRes?.model || DEFAULT_READONLY_MODEL || null;
      if (agyRes?.code !== 0 || !rawOut) {
        return {
          ok: false,
          rawOut,
          usedModel,
          error: (agyRes?.stderr || agyRes?.stdout || `exit code ${agyRes?.code}`).trim().slice(0, 220),
        };
      }

      let candidate = rawOut;
      try {
        const envObj = JSON.parse(rawOut);
        if (envObj && typeof envObj === 'object') {
          if (envObj.model && typeof envObj.model === 'string') {
            usedModel = envObj.model;
          }
          if (envObj.status === 'ERROR') {
            return {
              ok: false,
              rawOut,
              usedModel,
              error: envObj.error || 'agy returned ERROR status',
            };
          }
          if (envObj.structured_output && typeof envObj.structured_output === 'object') {
            candidate = envObj.structured_output;
          } else if (typeof envObj.response === 'string' && envObj.response.trim()) {
            candidate = envObj.response;
          }
        }
      } catch {
        // Let parseAiReport handle raw text
      }

      const finishedAt = formatLocalIso();
      const parsedRes = parseAiReport(candidate, finishedAt);
      if (parsedRes.ok && parsedRes.report) {
        return {
          ok: true,
          rawOut: typeof candidate === 'string' ? candidate : JSON.stringify(candidate, null, 2),
          usedModel,
          report: parsedRes.report,
          finishedAt,
        };
      }
      return {
        ok: false,
        rawOut,
        usedModel,
        error: parsedRes.error || 'Failed to parse agy structured output',
      };
    };

    if (remainingForAgy >= 15_000) {
      const firstTryTimeout = Math.min(55_000, Math.max(20_000, Math.floor(remainingForAgy * 0.62)));
      let parsedOutcome = null;
      let retriedCompact = false;

      try {
        const agyRes1 = await _runLocalAgy(analysisPrompt, {
          schemaObj: REPORT_JSON_SCHEMA,
          timeoutMs: firstTryTimeout,
          model: DEFAULT_READONLY_MODEL,
        });
        parsedOutcome = tryParseAgyResult(agyRes1);
        agyRawText = parsedOutcome.rawOut;
        if (!parsedOutcome.ok) {
          agyFallbackReason = parsedOutcome.error;
        }
      } catch (err) {
        agyFallbackReason = err?.message || String(err);
      }

      // Retry ONCE cleanly with a tighter compact (~8KB) prompt if Attempt 1 timed out or hit transient failure
      const leftAfterFirst = deadline - Date.now() - 2000;
      if ((!parsedOutcome || !parsedOutcome.ok) && leftAfterFirst >= 18_000 && _runLocalAgy === runLocalHeadlessAgy) {
        retriedCompact = true;
        const compactPrompt = formatShadowForkPrompt({ ...promptCtx, compact: true });
        const compactKB = (Buffer.byteLength(compactPrompt, 'utf8') / 1024).toFixed(1);
        tracker.update(
          'sidecar_infer',
          `首次推理超时/失败，使用精简上下文 (~${compactKB} KB) 重试中...`,
          `Shadow Fork 精简上下文重试中 (~${compactKB} KB)...`,
        );
        try {
          const retryRes = await _runLocalAgy(compactPrompt, {
            schemaObj: REPORT_JSON_SCHEMA,
            timeoutMs: Math.min(48_000, leftAfterFirst),
            model: DEFAULT_READONLY_MODEL,
          });
          parsedOutcome = tryParseAgyResult(retryRes);
          if (parsedOutcome.rawOut) agyRawText = parsedOutcome.rawOut;
          if (!parsedOutcome.ok) {
            agyFallbackReason = parsedOutcome.error;
          }
        } catch (err) {
          agyFallbackReason = err?.message || String(err);
        }
      }

      if (parsedOutcome && parsedOutcome.ok && parsedOutcome.report) {
        const rpt = parsedOutcome.report;
        const usedModel = parsedOutcome.usedModel;
        const etaLabel = formatShortEtaLabel(rpt.overall_eta_iso);
        const fellBackToDefaultModel = Boolean(DEFAULT_READONLY_MODEL && usedModel === 'default');
        const inferItems = [
          `状态: ${rpt.status} · 绑定 GPU: [${(rpt.gpu_indices || []).join(', ') || '无'}]${rpt.overall_progress_pct != null ? ` · 总进度 ${rpt.overall_progress_pct}%` : ''}`,
          ...(rpt.human_intervention?.needed
            ? [`人工介入: ${rpt.human_intervention.eta_window || formatShortEtaLabel(rpt.human_intervention.eta_iso) || rpt.human_intervention.urgency} — ${rpt.human_intervention.reason.slice(0, 80)}`]
            : ['人工介入: 暂无需人工干预']),
          ...(retriedCompact ? ['注: 首次请求超时后已自动通过精简上下文重试成功'] : []),
        ];
        tracker.finish('sidecar_infer', {
          status: (fellBackToDefaultModel || retriedCompact) ? 'warn' : 'done',
          detail: `模型 ${usedModel || 'default'} 返回成功 · 解析出 ${rpt.stages?.length || 0} 阶段 · 置信度 ${rpt.confidence}${etaLabel ? ` · 预计 ${etaLabel}` : ''}`,
          items: inferItems,
        });
        return {
          ok: true,
          mode: 'readonly',
          rawText: parsedOutcome.rawOut,
          parsed: rpt,
          error: null,
          meta: buildShadowForkMeta({ ...baseMetaArgs, model: usedModel, trace: tracker.getTrace() }),
          startedAt,
          finishedAt: parsedOutcome.finishedAt,
          durationMs: Math.max(0, Date.now() - startMs),
        };
      }
    } else {
      agyFallbackReason = 'Insufficient time budget for local agy --print';
    }

    // 4. Deterministic heuristic fallback — Shadow Fork ALWAYS returns useful normalized data
    const finishedAt = formatLocalIso();
    const heuristicObj = heuristicExtractReport({
      host,
      target: paneInfo.target || target,
      cwd: paneInfo.cwd || '',
      title: paneInfo.title || '',
      paneText: paneCapture,
      transcriptEntries,
      swarmPosts,
      siblingPanes,
      gpuContext,
      badges: paneAnalysis.badges,
      nowIso: finishedAt,
      fallbackReason: agyFallbackReason,
      taskLabel,
      gpuHints,
    });
    const parsedFallback = parseAiReport(heuristicObj, finishedAt);
    const fbReport = parsedFallback.ok ? parsedFallback.report : null;
    tracker.finish('sidecar_infer', {
      status: 'warn',
      detail: `本地 agy 回退至规则启发式提取 · 解析出 ${fbReport?.stages?.length || 0} 阶段 · 置信度 low`,
      items: agyFallbackReason ? [`回退原因: ${agyFallbackReason.slice(0, 140)}`] : [],
      stepText: '本地 AI 解析回退，已切换 Shadow Fork 规则启发式提取...',
    });

    return {
      ok: Boolean(parsedFallback.ok && fbReport),
      mode: 'readonly',
      rawText: agyRawText || JSON.stringify(heuristicObj, null, 2),
      parsed: fbReport,
      error: parsedFallback.ok ? null : (parsedFallback.error || agyFallbackReason || 'Heuristic extraction failed'),
      meta: buildShadowForkMeta({ ...baseMetaArgs, model: null, trace: tracker.getTrace() }),
      startedAt,
      finishedAt,
      durationMs: Math.max(0, Date.now() - startMs),
    };
  } catch (err) {
    return makeFailure(err?.message || String(err));
  }
}
