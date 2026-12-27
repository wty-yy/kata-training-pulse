// REST + SSE client and pure formatting/escaping utilities (zero dependencies)
import { t } from './i18n.js';

export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeAttr(value) {
  return escapeHtml(value).replace(/`/g, '&#96;');
}

function formatInlineMarkdown(escapedLine) {
  // Runs strictly on already HTML-escaped text (XSS-safe)
  const codeSpans = [];
  let text = escapedLine.replace(/`([^`]+)`/g, (_m, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code class="md-code">${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeSpans[Number(idx)] || '');
  return text;
}

export function renderSafeMarkdown(rawText) {
  if (!rawText) return '';
  const src = String(rawText).replace(/\r\n/g, '\n');
  const segments = [];
  const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let lastIdx = 0;
  let match;

  while ((match = fenceRe.exec(src)) !== null) {
    if (match.index > lastIdx) {
      segments.push({ type: 'text', value: src.slice(lastIdx, match.index) });
    }
    segments.push({ type: 'code', lang: match[1] || '', value: match[2] });
    lastIdx = fenceRe.lastIndex;
  }
  if (lastIdx < src.length) {
    segments.push({ type: 'text', value: src.slice(lastIdx) });
  }

  return segments
    .map((seg) => {
      if (seg.type === 'code') {
        return `<pre class="md-pre"><code>${escapeHtml(seg.value.replace(/\n$/, ''))}</code></pre>`;
      }
      const lines = seg.value.split('\n');
      const out = [];
      let inList = false;
      let paraLines = [];

      const flushPara = () => {
        if (paraLines.length === 0) return;
        out.push(`<p class="md-p">${paraLines.join('<br>')}</p>`);
        paraLines = [];
      };
      const closeList = () => {
        if (!inList) return;
        out.push('</ul>');
        inList = false;
      };

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          flushPara();
          closeList();
          continue;
        }
        const bullet = trimmed.match(/^(?:[-*•]|\d+\.)\s+(.+)$/);
        if (bullet) {
          flushPara();
          if (!inList) {
            out.push('<ul class="md-list">');
            inList = true;
          }
          out.push(`<li>${formatInlineMarkdown(escapeHtml(bullet[1]))}</li>`);
        } else {
          closeList();
          paraLines.push(formatInlineMarkdown(escapeHtml(line)));
        }
      }
      flushPara();
      closeList();
      return out.join('');
    })
    .join('');
}

export function getReportParsed(envelope) {
  if (!envelope || typeof envelope !== 'object') return null;
  if (envelope.parsed && typeof envelope.parsed === 'object') return envelope.parsed;
  if (envelope.report && typeof envelope.report === 'object') return envelope.report;
  if (envelope.task_name || envelope.status || Array.isArray(envelope.stages)) return envelope;
  return null;
}

export function parseIsoMs(iso) {
  if (!iso) return null;
  if (typeof iso === 'number' && Number.isFinite(iso)) return iso;
  const ms = Date.parse(String(iso));
  return Number.isFinite(ms) ? ms : null;
}

function pad2(n) {
  return String(Math.floor(Math.abs(n))).padStart(2, '0');
}

export function formatClockHms(ms) {
  if (!Number.isFinite(ms)) return '--:--:--';
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatClockHm(ms) {
  if (!Number.isFinite(ms)) return '--:--';
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatExactClock(isoOrMs, nowMs = Date.now()) {
  const ms = parseIsoMs(isoOrMs);
  if (ms === null) return '--';
  const target = new Date(ms);
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const dayDiff = Math.round((startOfTarget - startOfToday) / 86400000);
  const hm = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;

  if (dayDiff === 0) return `${t('time.today')} ${hm}`;
  if (dayDiff === 1) return `${t('time.tomorrow')} ${hm}`;
  if (dayDiff === 2) return `${t('time.dayAfterTomorrow')} ${hm}`;
  if (dayDiff === -1) return `${t('time.yesterday')} ${hm}`;
  return `${pad2(target.getMonth() + 1)}/${pad2(target.getDate())} ${hm}`;
}

export function formatCountdown(isoOrMs, nowMs = Date.now()) {
  const targetMs = parseIsoMs(isoOrMs);
  if (targetMs === null) return { text: '--:--:--', isOverdue: false, diffMs: null };
  const diffMs = targetMs - nowMs;
  const isOverdue = diffMs < 0;
  const absSec = Math.floor(Math.abs(diffMs) / 1000);
  const days = Math.floor(absSec / 86400);
  const hours = Math.floor((absSec % 86400) / 3600);
  const mins = Math.floor((absSec % 3600) / 60);
  const secs = absSec % 60;

  let core;
  if (days >= 1) {
    core = `${days}d ${pad2(hours)}:${pad2(mins)}:${pad2(secs)}`;
  } else {
    core = `${pad2(hours)}:${pad2(mins)}:${pad2(secs)}`;
  }

  return {
    text: isOverdue ? `${t('time.overduePrefix')}${core}` : core,
    isOverdue,
    diffMs,
  };
}

export function formatRelativeAge(isoOrMs, nowMs = Date.now()) {
  const ms = parseIsoMs(isoOrMs);
  if (ms === null) return t('time.notUpdated');
  const sec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (sec < 10) return t('time.justNow');
  if (sec < 60) return t('time.secondsAgo', { n: sec });
  const min = Math.floor(sec / 60);
  if (min < 60) return t('time.minutesAgo', { n: min });
  const hr = Math.floor(min / 60);
  if (hr < 24) return t('time.hoursAgo', { n: hr });
  const day = Math.floor(hr / 24);
  return t('time.daysAgo', { n: day });
}

export function formatDurationShort(hours) {
  if (!Number.isFinite(hours) || hours <= 0) return '';
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  if (hours < 24) {
    const rounded = Math.round(hours * 10) / 10;
    return `${rounded}h`;
  }
  const days = Math.floor(hours / 24);
  const remH = Math.round(hours % 24);
  return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
}

export function formatGiB(mib) {
  if (!Number.isFinite(mib)) return '--';
  return (mib / 1024).toFixed(1);
}

export function extractSessionName(target) {
  if (!target) return '';
  const idx = String(target).indexOf(':');
  return idx >= 0 ? String(target).slice(0, idx) : String(target);
}

export function buildTmuxAttachCommand(host, target) {
  const session = extractSessionName(target);
  const safeSession = session.replace(/'/g, "'\\''");
  const safeHost = String(host || '').trim();
  return `ssh -t ${safeHost} "tmux attach -t '${safeSession}'"`;
}

export async function copyToClipboard(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below for non-secure HTTP origins
    }
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    el.style.left = '-9999px';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

// ============================================================================
// HTTP REST Client
// ============================================================================

async function requestJson(url, options = {}) {
  const init = {
    method: options.method || 'GET',
    headers: {
      Accept: 'application/json',
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  };

  const res = await fetch(url, init);
  let payload = null;
  const text = await res.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { message: text };
    }
  }

  if (!res.ok) {
    const errMsg = payload?.error || payload?.message || `HTTP ${res.status}`;
    const err = new Error(errMsg);
    err.status = res.status;
    err.payload = payload;
    throw err;
  }
  return payload;
}

export const api = {
  getState: () => requestJson('/api/state'),

  getCompactState: ({ sinceRev, bootId } = {}) => {
    const params = new URLSearchParams({ view: 'compact' });
    if (Number.isInteger(sinceRev) && sinceRev >= 0 && bootId) {
      params.set('sinceRev', String(sinceRev));
      params.set('bootId', String(bootId));
    }
    return requestJson(`/api/state?${params.toString()}`);
  },

  getPaneDetail: (paneKey) =>
    requestJson(`/api/panes/detail?paneKey=${encodeURIComponent(String(paneKey || ''))}`),

  getPanesDiscovery: (host) =>
    requestJson(
      host
        ? `/api/panes/discovery?host=${encodeURIComponent(String(host))}`
        : '/api/panes/discovery',
    ),

  refreshTelemetry: (host, { compact = false } = {}) =>
    requestJson('/api/telemetry/refresh', {
      method: 'POST',
      body: {
        ...(host ? { host } : {}),
        ...(compact ? { compact: true } : {}),
      },
    }),

  addServer: (host, label) =>
    requestJson('/api/servers', {
      method: 'POST',
      body: { host, ...(label ? { label } : {}) },
    }),

  removeServer: (host) =>
    requestJson('/api/servers/remove', {
      method: 'POST',
      body: { host },
    }),

  reorderServers: (hosts) =>
    requestJson('/api/servers/reorder', {
      method: 'POST',
      body: { hosts },
    }),

  pinPane: ({ host, target, label, autoQueryMinutes = 0 }) =>
    requestJson('/api/panes/pin', {
      method: 'POST',
      body: { host, target, label, autoQueryMinutes },
    }),

  updatePane: ({ paneKey, label, autoQueryMinutes }) =>
    requestJson('/api/panes/update', {
      method: 'POST',
      body: { paneKey, label, autoQueryMinutes },
    }),

  unpinPane: (paneKey) =>
    requestJson('/api/panes/unpin', {
      method: 'POST',
      body: { paneKey },
    }),

  reorderPanes: (paneKeys) =>
    requestJson('/api/panes/reorder', {
      method: 'POST',
      body: { paneKeys },
    }),

  queryPane: ({ paneKey, mode = 'readonly', customPrompt }) =>
    requestJson('/api/query', {
      method: 'POST',
      body: {
        paneKey,
        mode,
        ...(customPrompt ? { customPrompt } : {}),
      },
    }),

  queryAll: ({ mode = 'readonly', host } = {}) =>
    requestJson('/api/query-all', {
      method: 'POST',
      body: { mode, ...(host ? { host } : {}) },
    }),

  ackIntervention: ({ paneKey, status, snoozeMinutes, note }) =>
    requestJson('/api/interventions/ack', {
      method: 'POST',
      body: {
        paneKey,
        status,
        ...(snoozeMinutes !== undefined ? { snoozeMinutes } : {}),
        ...(note !== undefined ? { note } : {}),
      },
    }),

  updateSettings: ({ pollIntervalSec, alertLeadMinutes, promptTemplate }) =>
    requestJson('/api/settings', {
      method: 'PUT',
      body: {
        ...(pollIntervalSec !== undefined ? { pollIntervalSec } : {}),
        ...(alertLeadMinutes !== undefined ? { alertLeadMinutes } : {}),
        ...(promptTemplate !== undefined ? { promptTemplate } : {}),
      },
    }),

  resetPromptTemplate: () =>
    requestJson('/api/settings/reset-prompt', {
      method: 'POST',
      body: {},
    }),

  checkHealth: () => requestJson('/api/health'),

  getAssistantState: () => requestJson('/api/assistant/state'),

  newAssistantSession: ({ title, conversationId } = {}) =>
    requestJson('/api/assistant/new', {
      method: 'POST',
      body: {
        ...(title ? { title } : {}),
        ...(conversationId ? { conversationId } : {}),
      },
    }),

  selectAssistantSession: (sessionId) =>
    requestJson('/api/assistant/select', {
      method: 'POST',
      body: { sessionId },
    }),

  sendAssistantMessage: ({ prompt, sessionId, newConversation, conversationId }) =>
    requestJson('/api/assistant/message', {
      method: 'POST',
      body: {
        prompt,
        ...(sessionId ? { sessionId } : {}),
        ...(newConversation ? { newConversation: true } : {}),
        ...(conversationId ? { conversationId } : {}),
      },
    }),

  cancelAssistant: () =>
    requestJson('/api/assistant/cancel', {
      method: 'POST',
      body: {},
    }),

  restartServer: () =>
    requestJson('/api/assistant/restart', {
      method: 'POST',
      body: {},
    }),

  getAssistantTerminalStatus: () => requestJson('/api/assistant/terminal/status'),

  controlAssistantTerminalSession: ({ action = 'ensure', conversationId, cols, rows } = {}) =>
    requestJson('/api/assistant/terminal/session', {
      method: 'POST',
      body: {
        action,
        ...(conversationId ? { conversationId } : {}),
        ...(Number.isFinite(cols) ? { cols } : {}),
        ...(Number.isFinite(rows) ? { rows } : {}),
      },
    }),

  pasteAssistantTerminalImage: ({ mimeType, dataBase64, filename = '' } = {}) =>
    pasteAssistantTerminalImage({ mimeType, dataBase64, filename }),
};

export async function pasteAssistantTerminalImage({ mimeType, dataBase64, filename = '' } = {}) {
  return requestJson('/api/assistant/terminal/paste-image', {
    method: 'POST',
    body: {
      mimeType,
      dataBase64,
      filename,
    },
  });
}

// ============================================================================
// SSE Real-Time Event Stream
// ============================================================================

export function connectEvents(handlers = {}) {
  let es = null;
  let closed = false;
  let paused = false;
  let retryTimer = null;
  let retryAttempt = 0;
  const retryDelays = [1000, 2000, 3000, 5000];
  const mode = handlers.mode || (handlers.onStateDelta ? 'delta' : 'legacy');

  function safeParse(raw) {
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }

  function buildUrl() {
    if (mode !== 'delta') return '/api/events';
    const params = new URLSearchParams({ mode: 'delta' });
    const sync = handlers.getSyncParams?.();
    if (sync && Number.isInteger(sync.sinceRev) && sync.sinceRev >= 0 && sync.bootId) {
      params.set('sinceRev', String(sync.sinceRev));
      params.set('bootId', String(sync.bootId));
    }
    return `/api/events?${params.toString()}`;
  }

  function closeStreamOnly() {
    clearTimeout(retryTimer);
    retryTimer = null;
    if (es) {
      try { es.close(); } catch { /* noop */ }
      es = null;
    }
  }

  function openStream() {
    if (closed || paused) return;
    closeStreamOnly();

    const stream = new EventSource(buildUrl());
    es = stream;

    stream.onopen = () => {
      if (es !== stream) return;
      retryAttempt = 0;
      handlers.onOpen?.();
    };

    stream.onerror = () => {
      if (es !== stream) return;
      handlers.onError?.();
      // Always close & reopen with fresh sinceRev/bootId instead of native EventSource replaying stale query params
      closeStreamOnly();
      if (!closed && !paused) {
        const delay = retryDelays[Math.min(retryAttempt, retryDelays.length - 1)];
        retryAttempt += 1;
        retryTimer = setTimeout(openStream, delay);
      }
    };

    stream.addEventListener('sync', (ev) => {
      if (es !== stream) return;
      const data = safeParse(ev.data);
      if (data) handlers.onSync?.(data);
    });

    stream.addEventListener('state_delta', (ev) => {
      if (es !== stream) return;
      const data = safeParse(ev.data);
      if (data) handlers.onStateDelta?.(data);
    });

    stream.addEventListener('state', (ev) => {
      if (es !== stream) return;
      const data = safeParse(ev.data);
      if (data) handlers.onState?.(data);
    });

    stream.addEventListener('telemetry', (ev) => {
      if (es !== stream) return;
      const data = safeParse(ev.data);
      if (data) handlers.onTelemetry?.(data);
    });

    stream.addEventListener('query_progress', (ev) => {
      if (es !== stream) return;
      const data = safeParse(ev.data);
      if (data) handlers.onQueryProgress?.(data);
    });

    stream.addEventListener('report', (ev) => {
      if (es !== stream) return;
      const data = safeParse(ev.data);
      if (data) handlers.onReport?.(data);
    });

    stream.addEventListener('alert', (ev) => {
      if (es !== stream) return;
      const data = safeParse(ev.data);
      if (data) handlers.onAlert?.(data);
    });

    stream.addEventListener('assistant_state', (ev) => {
      if (es !== stream) return;
      const data = safeParse(ev.data);
      if (data) handlers.onAssistantState?.(data);
    });

    stream.addEventListener('assistant_event', (ev) => {
      if (es !== stream) return;
      const data = safeParse(ev.data);
      if (data) handlers.onAssistantEvent?.(data);
    });

    stream.addEventListener('assistant_done', (ev) => {
      if (es !== stream) return;
      const data = safeParse(ev.data);
      if (data) handlers.onAssistantDone?.(data);
    });
  }

  openStream();

  return {
    pause() {
      if (closed || paused) return;
      paused = true;
      closeStreamOnly();
    },
    resume() {
      if (closed) return;
      if (!paused && es && es.readyState !== EventSource.CLOSED) return;
      paused = false;
      retryAttempt = 0;
      openStream();
    },
    isPaused() {
      return paused;
    },
    close() {
      closed = true;
      paused = false;
      closeStreamOnly();
    },
  };
}
