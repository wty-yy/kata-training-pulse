// Universal training status schema, prompt template, and resilient JSON report parser.

export const SENTINEL_START = '<<<TRAIN_STATUS_JSON';
export const SENTINEL_END = 'TRAIN_STATUS_JSON>>>';
export const SCHEMA_VERSION = 1;

export const VALID_TASK_STATUSES = [
  'running',
  'waiting_human',
  'queued',
  'completed',
  'paused',
  'failed',
  'idle',
];

export const VALID_STAGE_STATUSES = [
  'done',
  'running',
  'pending',
  'blocked',
  'skipped',
  'failed',
];

export const VALID_CONFIDENCE = ['high', 'medium', 'low'];
export const VALID_URGENCY = ['none', 'upcoming', 'soon', 'now'];

const REPORT_IDENTITY_KEYS = new Set([
  'schema_version',
  'task_name',
  'project',
  'status',
  'summary',
  'gpu_indices',
  'overall_progress_pct',
  'overall_eta_iso',
  'stages',
  'human_intervention',
  'metrics',
  'auto_supervision',
]);

export const DEFAULT_PROMPT_TEMPLATE = [
  '【只读状态汇报请求】当前时间 {{CURRENT_TIME_ISO}}，主机 {{HOST}}，窗格 {{TARGET}}。',
  '严格要求：1) 绝对不要停止、重启、修改任何正在运行的训练进程；2) 绝对不要取消、改动你已有的定时任务/cron/timer/swarm/监控计划；3) 如有需要，仅做只读检查（查看当前训练日志、进程、GPU占用与剩余阶段计划），不要执行写操作或新训练。',
  '请汇总汇报：当前训练任务与项目名、本任务实际绑定的 GPU 编号列表（0起始整数数组）、当前状态与总体进度、预计全部完成时间（ISO8601 且带 +08:00 时区，如 2026-12-16T22:30:00+08:00）、关键训练指标、完整多阶段流水线 stages（包含已完成 done / 进行中 running / 待执行 pending / 阻塞 blocked 阶段，标注每阶段 progress_pct、start_iso、eta_iso、duration_hours、needs_human_after 与备注）、是否及何时需要人工介入 human_intervention（含 needed、urgency、eta_iso、eta_window、stage_id、reason、decision_options 决策选项）、以及当前自动监控 auto_supervision 情况。',
  '输出格式硬性要求：不要输出多余寒暄或 markdown 代码块，仅输出一个合法 JSON 对象，并以固定边界标记包裹：开头紧接 <<<TRAIN_STATUS_JSON ，结尾紧接 TRAIN_STATUS_JSON>>> 。',
  'JSON 字段模板：{"schema_version":1,"reported_at":"{{CURRENT_TIME_ISO}}","task_name":"","project":"","status":"running|waiting_human|queued|completed|paused|failed|idle","summary":"","gpu_indices":[0],"overall_progress_pct":0,"overall_eta_iso":"ISO8601+08:00或null","overall_eta_range":"如 今天22:00-23:00 或null","confidence":"high|medium|low","metrics":{"current_step":null,"total_steps":null,"unit":"iter","speed":"如 8.1s/iter","key_metric":""},"stages":[{"id":"stage-1","name":"","status":"done|running|pending|blocked|skipped|failed","progress_pct":0,"start_iso":null,"eta_iso":null,"duration_hours":null,"needs_human_after":false,"note":""}],"human_intervention":{"needed":false,"urgency":"none|upcoming|soon|now","eta_iso":null,"eta_window":null,"stage_id":null,"reason":"","decision_options":[]},"auto_supervision":{"has_timer_or_cron":false,"description":""},"risks_or_notes":""}',
].join('\n');

export const REPORT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'schema_version',
    'reported_at',
    'task_name',
    'project',
    'status',
    'summary',
    'gpu_indices',
    'overall_progress_pct',
    'overall_eta_iso',
    'overall_eta_range',
    'confidence',
    'metrics',
    'stages',
    'human_intervention',
    'auto_supervision',
    'risks_or_notes',
  ],
  properties: {
    schema_version: { type: 'integer', enum: [1] },
    reported_at: { type: 'string' },
    task_name: { type: 'string' },
    project: { type: 'string' },
    status: { type: 'string', enum: VALID_TASK_STATUSES },
    summary: { type: 'string' },
    gpu_indices: {
      type: 'array',
      items: { type: 'integer', minimum: 0 },
    },
    overall_progress_pct: { type: ['number', 'null'], minimum: 0, maximum: 100 },
    overall_eta_iso: { type: ['string', 'null'] },
    overall_eta_range: { type: ['string', 'null'] },
    confidence: { type: 'string', enum: VALID_CONFIDENCE },
    metrics: {
      type: 'object',
      additionalProperties: false,
      required: ['current_step', 'total_steps', 'unit', 'speed', 'key_metric'],
      properties: {
        current_step: { type: ['number', 'null'] },
        total_steps: { type: ['number', 'null'] },
        unit: { type: ['string', 'null'] },
        speed: { type: ['string', 'null'] },
        key_metric: { type: ['string', 'null'] },
      },
    },
    stages: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'name',
          'status',
          'progress_pct',
          'start_iso',
          'eta_iso',
          'duration_hours',
          'needs_human_after',
          'note',
        ],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          status: { type: 'string', enum: VALID_STAGE_STATUSES },
          progress_pct: { type: ['number', 'null'], minimum: 0, maximum: 100 },
          start_iso: { type: ['string', 'null'] },
          eta_iso: { type: ['string', 'null'] },
          duration_hours: { type: ['number', 'null'] },
          needs_human_after: { type: 'boolean' },
          note: { type: 'string' },
        },
      },
    },
    human_intervention: {
      type: 'object',
      additionalProperties: false,
      required: [
        'needed',
        'urgency',
        'eta_iso',
        'eta_window',
        'stage_id',
        'reason',
        'decision_options',
      ],
      properties: {
        needed: { type: 'boolean' },
        urgency: { type: 'string', enum: VALID_URGENCY },
        eta_iso: { type: ['string', 'null'] },
        eta_window: { type: ['string', 'null'] },
        stage_id: { type: ['string', 'null'] },
        reason: { type: 'string' },
        decision_options: {
          type: 'array',
          items: { type: 'string' },
        },
      },
    },
    auto_supervision: {
      type: 'object',
      additionalProperties: false,
      required: ['has_timer_or_cron', 'description'],
      properties: {
        has_timer_or_cron: { type: 'boolean' },
        description: { type: 'string' },
      },
    },
    risks_or_notes: { type: 'string' },
  },
};

export function formatLocalIso(input = new Date()) {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    return formatLocalIso(new Date());
  }
  const pad = (n) => String(n).padStart(2, '0');
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hour = pad(date.getHours());
  const min = pad(date.getMinutes());
  const sec = pad(date.getSeconds());
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMin);
  const offH = pad(Math.floor(absOffset / 60));
  const offM = pad(absOffset % 60);
  return `${year}-${month}-${day}T${hour}:${min}:${sec}${sign}${offH}:${offM}`;
}

export function sanitizeTaskId(taskId) {
  const raw = String(taskId ?? '').trim();
  if (!raw) return '';
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

export function makePaneKey(host, target, taskId = '') {
  const base = `${String(host ?? '').trim()}::${String(target ?? '').trim()}`;
  const cleanTaskId = sanitizeTaskId(taskId);
  return cleanTaskId ? `${base}#${cleanTaskId}` : base;
}

export function parsePaneKey(paneKey) {
  const raw = String(paneKey ?? '');
  const idx = raw.indexOf('::');
  if (idx === -1) {
    return { host: raw.trim(), target: '' };
  }
  const host = raw.slice(0, idx).trim();
  const rest = raw.slice(idx + 2).trim();
  const hashIdx = rest.indexOf('#');
  if (hashIdx === -1) {
    return { host, target: rest };
  }
  const target = rest.slice(0, hashIdx).trim();
  const taskId = sanitizeTaskId(rest.slice(hashIdx + 1));
  if (!taskId) {
    return { host, target };
  }
  return { host, target, taskId };
}

export function renderPrompt(template, context = {}) {
  const tpl = typeof template === 'string' && template.trim()
    ? template
    : DEFAULT_PROMPT_TEMPLATE;
  const vars = {
    CURRENT_TIME_ISO: formatLocalIso(),
    HOST: '',
    TARGET: '',
    ...context,
  };
  return tpl.replace(/\{\{\s*([A-Z0-9_]+)\s*\}\}/g, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(vars, key) && vars[key] != null) {
      return String(vars[key]);
    }
    return match;
  });
}

function stripAnsi(text) {
  return String(text ?? '')
    // CSI sequences
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // OSC sequences
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    // Other 2-byte ESC sequences
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\uFEFF/g, '');
}

function buildWrapTolerantRegex(literal, flags = 'g') {
  const parts = Array.from(literal).map((ch) => {
    const escaped = ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return escaped;
  });
  return new RegExp(parts.join('(?:\\r?\\n[ \\t│┃|]*)?'), flags);
}

const SENTINEL_START_RE = buildWrapTolerantRegex(SENTINEL_START, 'g');
const SENTINEL_END_RE = buildWrapTolerantRegex(SENTINEL_END, 'g');

function dedentBlock(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return String(text ?? '');
  let minIndent = Infinity;
  for (const line of nonEmpty) {
    const m = line.match(/^([ \t]*)/);
    const len = m ? m[1].length : 0;
    if (len < minIndent) minIndent = len;
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) {
    return lines.join('\n');
  }
  return lines.map((l) => (l.length >= minIndent ? l.slice(minIndent) : l.trimStart())).join('\n');
}

function repairTerminalLineWraps(text, { stripBorders = false } = {}) {
  let src = dedentBlock(String(text ?? ''));
  if (stripBorders) {
    src = dedentBlock(
      src
        .split(/\r?\n/)
        .map((line) => line.replace(/^\s*[│┃|]\s?/, '').replace(/\s?[│┃|]\s*$/, ''))
        .join('\n'),
    );
  }

  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];

    if (inString) {
      if (escaped) {
        if (ch === '\r' || ch === '\n') {
          // A backslash followed by raw terminal line-wrap newline:
          // consume newline so the intended escaped char on the next line remains escaped.
          if (ch === '\r' && src[i + 1] === '\n') i += 1;
          continue;
        }
        out += ch;
        escaped = false;
        continue;
      }

      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }

      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }

      if (ch === '\r' || ch === '\n') {
        // Literal newlines inside JSON string literals are illegal in JSON;
        // they come from terminal column wrapping. Collapse the wrap cleanly.
        if (ch === '\r' && src[i + 1] === '\n') i += 1;
        if (stripBorders) {
          while (i + 1 < src.length && (src[i + 1] === ' ' || src[i + 1] === '\t')) {
            i += 1;
          }
        }
        continue;
      }

      if (ch === '\t') {
        out += '\\t';
        continue;
      }

      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        continue;
      }

      out += ch;
      continue;
    }

    // Outside JSON string literal
    if (ch === '"') {
      out += ch;
      inString = true;
      escaped = false;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      // Check if this newline split a primitive token (e.g., tr\nue, 12.\n5, -1\n0)
      const prevChar = out.length > 0 ? out[out.length - 1] : '';
      let nextIdx = i + 1;
      while (stripBorders && nextIdx < src.length && (src[nextIdx] === ' ' || src[nextIdx] === '\t')) {
        nextIdx += 1;
      }
      const nextChar = nextIdx < src.length ? src[nextIdx] : '';
      const isTokenChar = (c) => /[a-zA-Z0-9._+-]/.test(c);
      if (isTokenChar(prevChar) && isTokenChar(nextChar)) {
        if (stripBorders) i = nextIdx - 1;
        continue;
      }
      out += ' ';
      continue;
    }

    out += ch;
  }

  // Remove trailing commas before closing } or ]
  out = out.replace(/,\s*([}\]])/g, '$1');
  return out.trim();
}

function tryParseJsonCandidate(rawCandidate) {
  const noAnsi = stripAnsi(rawCandidate);
  const dedented = dedentBlock(noAnsi);
  const cleaned = dedented.trim();
  if (!cleaned) return null;

  const attempts = [
    () => cleaned,
    () => cleaned.replace(/,\s*([}\]])/g, '$1'),
    () => repairTerminalLineWraps(dedented, { stripBorders: false }),
    () => repairTerminalLineWraps(noAnsi, { stripBorders: true }),
    () => {
      // Also normalize smart quotes if they somehow appeared around keys/values
      const repaired = repairTerminalLineWraps(noAnsi, { stripBorders: true });
      return repaired.replace(/[“”]/g, '"');
    },
  ];

  for (const makeText of attempts) {
    try {
      const candidateText = makeText();
      if (!candidateText) continue;
      const parsed = JSON.parse(candidateText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Try next repair strategy
    }
  }
  return null;
}

function isPromptEcho(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (typeof obj.status === 'string' && obj.status.includes('|')) return true;
  if (typeof obj.confidence === 'string' && obj.confidence.includes('|')) return true;
  if (typeof obj.overall_eta_iso === 'string' && obj.overall_eta_iso.includes('ISO8601')) return true;
  if (typeof obj.reported_at === 'string' && obj.reported_at.includes('{{CURRENT_TIME_ISO}}')) return true;
  return false;
}

function looksLikeReportObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (isPromptEcho(obj)) return false;
  let hits = 0;
  for (const key of Object.keys(obj)) {
    if (REPORT_IDENTITY_KEYS.has(key)) hits += 1;
  }
  return hits >= 1;
}

function unwrapEnvelopeIfNeeded(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (looksLikeReportObject(obj)) return obj;

  // Handle agy -p --output-format json envelopes such as { structured_output, result, output, response }
  for (const field of ['structured_output', 'report', 'parsed', 'data', 'result', 'output', 'response', 'text']) {
    const val = obj[field];
    if (!val) continue;
    if (typeof val === 'object' && !Array.isArray(val) && looksLikeReportObject(val)) {
      return val;
    }
    if (typeof val === 'string') {
      const nested = extractObjectFromString(val);
      if (nested && looksLikeReportObject(nested.obj)) {
        return nested.obj;
      }
    }
  }
  return null;
}

function extractBalancedJsonObjects(text) {
  const results = [];
  const src = String(text ?? '');
  let inString = false;
  let escaped = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          results.push(src.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }

  return results;
}

function extractSentinelCandidates(text) {
  const starts = [];
  const ends = [];

  SENTINEL_START_RE.lastIndex = 0;
  let m;
  while ((m = SENTINEL_START_RE.exec(text)) !== null) {
    starts.push({ index: m.index, endIndex: m.index + m[0].length });
  }

  SENTINEL_END_RE.lastIndex = 0;
  while ((m = SENTINEL_END_RE.exec(text)) !== null) {
    ends.push({ index: m.index, endIndex: m.index + m[0].length });
  }

  const pairs = [];
  // Pair each start with the nearest subsequent end that precedes the next start (or any later end)
  for (let s = 0; s < starts.length; s += 1) {
    const st = starts[s];
    const nextStartIdx = s + 1 < starts.length ? starts[s + 1].index : Infinity;
    const endMatch = ends.find((e) => e.index >= st.endIndex && e.index <= nextStartIdx)
      || ends.find((e) => e.index >= st.endIndex);
    if (endMatch) {
      pairs.push(text.slice(st.endIndex, endMatch.index));
    }
  }
  return pairs;
}

function extractFencedCandidates(text) {
  const candidates = [];
  const re = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[1] && m[1].trim()) {
      candidates.push(m[1]);
    }
  }
  return candidates;
}

function extractObjectFromString(rawText) {
  const cleaned = stripAnsi(rawText);

  // 1. Explicit sentinel pairs (last to first, so prompt mentions earlier in capture-pane are skipped)
  const sentinelBlocks = extractSentinelCandidates(cleaned);
  for (let i = sentinelBlocks.length - 1; i >= 0; i -= 1) {
    const parsed = tryParseJsonCandidate(sentinelBlocks[i]);
    const unwrapped = unwrapEnvelopeIfNeeded(parsed) || parsed;
    if (unwrapped && looksLikeReportObject(unwrapped)) {
      return { obj: unwrapped, method: 'sentinel' };
    }
  }
  // If sentinel block contained a valid non-echo object even without recognized keys, still check after
  for (let i = sentinelBlocks.length - 1; i >= 0; i -= 1) {
    const parsed = tryParseJsonCandidate(sentinelBlocks[i]);
    if (parsed && !isPromptEcho(parsed)) {
      return { obj: parsed, method: 'sentinel' };
    }
  }

  // 2. Fenced markdown ```json ... ``` blocks (last to first)
  const fencedBlocks = extractFencedCandidates(cleaned);
  for (let i = fencedBlocks.length - 1; i >= 0; i -= 1) {
    const parsed = tryParseJsonCandidate(fencedBlocks[i]);
    const unwrapped = unwrapEnvelopeIfNeeded(parsed);
    if (unwrapped && looksLikeReportObject(unwrapped)) {
      return { obj: unwrapped, method: 'fenced' };
    }
  }

  // 3. Direct parse of entire string (e.g. agy --output-format json or pure JSON output)
  const direct = tryParseJsonCandidate(cleaned);
  if (direct) {
    const unwrapped = unwrapEnvelopeIfNeeded(direct);
    if (unwrapped) {
      return { obj: unwrapped, method: 'direct' };
    }
  }

  // 4. Last balanced JSON object in text (both raw and line-wrap-repaired text)
  const sources = [
    cleaned,
    repairTerminalLineWraps(cleaned, { stripBorders: false }),
    repairTerminalLineWraps(cleaned, { stripBorders: true }),
  ];

  for (const src of sources) {
    const objects = extractBalancedJsonObjects(src);
    for (let i = objects.length - 1; i >= 0; i -= 1) {
      const parsed = tryParseJsonCandidate(objects[i]);
      const unwrapped = unwrapEnvelopeIfNeeded(parsed);
      if (unwrapped && looksLikeReportObject(unwrapped)) {
        return { obj: unwrapped, method: 'balanced' };
      }
    }
  }

  return null;
}

function toFiniteNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const trimmed = val.trim().replace(/%$/, '');
    if (!trimmed) return null;
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return null;
}

function clampPct(val) {
  const num = toFiniteNumber(val);
  if (num === null) return null;
  const clamped = Math.max(0, Math.min(100, num));
  return Math.round(clamped * 100) / 100;
}

function normalizeIsoOrNull(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || /^(null|none|n\/a|unknown|未知|无|-)$/i.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return null;
  // Preserve explicit timezone ISO strings; normalize bare date/time strings to local offset ISO
  if (/[zZ]|[+-]\d{2}:\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  return formatLocalIso(new Date(ms));
}

function normalizeString(val, fallback = '') {
  if (val === null || val === undefined) return fallback;
  if (Array.isArray(val)) {
    return val.map((x) => String(x ?? '').trim()).filter(Boolean).join('; ') || fallback;
  }
  return String(val).trim();
}

function normalizeNullableString(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s || /^(null|none)$/i.test(s)) return null;
  return s;
}

function normalizeTaskStatus(val, stages) {
  const s = String(val ?? '').trim().toLowerCase();
  if (VALID_TASK_STATUSES.includes(s)) return s;
  if (['active', 'training', 'in_progress', 'in-progress', 'working'].includes(s)) return 'running';
  if (['waiting', 'needs_human', 'need_human', 'blocked', 'intervention', 'pending_human'].includes(s)) {
    return 'waiting_human';
  }
  if (['done', 'finished', 'complete', 'success', 'succeeded'].includes(s)) return 'completed';
  if (['pending', 'scheduled', 'waiting_gpu'].includes(s)) return 'queued';
  if (['stopped', 'halted', 'suspended'].includes(s)) return 'paused';
  if (['error', 'crashed', 'aborted', 'oom'].includes(s)) return 'failed';

  if (Array.isArray(stages) && stages.length > 0) {
    if (stages.some((st) => st.status === 'running')) return 'running';
    if (stages.some((st) => st.status === 'blocked')) return 'waiting_human';
    if (stages.some((st) => st.status === 'failed')) return 'failed';
    if (stages.every((st) => st.status === 'done' || st.status === 'skipped')) return 'completed';
  }
  return 'idle';
}

function normalizeStageStatus(val) {
  const s = String(val ?? '').trim().toLowerCase();
  if (VALID_STAGE_STATUSES.includes(s)) return s;
  if (['completed', 'complete', 'finished', 'success', 'succeeded'].includes(s)) return 'done';
  if (['active', 'in_progress', 'in-progress', 'training', 'working'].includes(s)) return 'running';
  if (['queued', 'todo', 'upcoming', 'waiting', 'scheduled', 'not_started'].includes(s)) return 'pending';
  if (['waiting_human', 'paused', 'halted', 'needs_human'].includes(s)) return 'blocked';
  if (['error', 'crashed', 'aborted'].includes(s)) return 'failed';
  if (['skip', 'cancelled', 'canceled'].includes(s)) return 'skipped';
  return 'pending';
}

function normalizeGpuIndices(val) {
  const nums = new Set();
  const addFrom = (item) => {
    if (typeof item === 'number' && Number.isInteger(item) && item >= 0) {
      nums.add(item);
      return;
    }
    if (typeof item === 'string') {
      const matches = item.match(/\d+/g);
      if (matches) {
        for (const m of matches) {
          const n = Number(m);
          if (Number.isInteger(n) && n >= 0 && n < 64) nums.add(n);
        }
      }
    }
  };

  if (Array.isArray(val)) {
    for (const item of val) addFrom(item);
  } else if (val !== null && val !== undefined) {
    addFrom(val);
  }

  return Array.from(nums).sort((a, b) => a - b);
}

function normalizeConfidence(val) {
  const s = String(val ?? '').trim().toLowerCase();
  if (VALID_CONFIDENCE.includes(s)) return s;
  return 'medium';
}

function normalizeUrgency(val, needed, etaIso, nowMs) {
  if (!needed) return 'none';
  const s = String(val ?? '').trim().toLowerCase();
  if (VALID_URGENCY.includes(s) && s !== 'none') return s;
  if (etaIso) {
    const etaMs = Date.parse(etaIso);
    if (!Number.isNaN(etaMs)) {
      const diffMin = (etaMs - nowMs) / 60000;
      if (diffMin <= 30) return 'now';
      if (diffMin <= 180) return 'soon';
      return 'upcoming';
    }
  }
  return 'upcoming';
}

function normalizeDecisionOptions(val) {
  if (Array.isArray(val)) {
    return val.map((x) => String(x ?? '').trim()).filter(Boolean);
  }
  if (typeof val === 'string' && val.trim()) {
    return val
      .split(/[;\n；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

export function normalizeReport(rawObj, fallbackNowIso) {
  const obj = rawObj && typeof rawObj === 'object' ? rawObj : {};
  const nowIso = normalizeIsoOrNull(fallbackNowIso) || formatLocalIso();
  const nowMs = Date.parse(nowIso) || Date.now();

  const rawStages = Array.isArray(obj.stages) ? obj.stages : [];
  const stages = rawStages.map((st, idx) => {
    const item = st && typeof st === 'object' ? st : {};
    const status = normalizeStageStatus(item.status);
    let progressPct = clampPct(item.progress_pct);
    if (progressPct === null && status === 'done') {
      progressPct = 100;
    }
    const dur = toFiniteNumber(item.duration_hours);
    return {
      id: normalizeString(item.id, `stage-${idx + 1}`),
      name: normalizeString(item.name, `Stage ${idx + 1}`),
      status,
      progress_pct: progressPct,
      start_iso: normalizeIsoOrNull(item.start_iso),
      eta_iso: normalizeIsoOrNull(item.eta_iso),
      duration_hours: dur !== null && dur >= 0 ? Math.round(dur * 100) / 100 : null,
      needs_human_after: Boolean(item.needs_human_after),
      note: normalizeString(item.note, ''),
    };
  });

  const rawHi = obj.human_intervention && typeof obj.human_intervention === 'object'
    ? obj.human_intervention
    : {};
  const rawAuto = obj.auto_supervision && typeof obj.auto_supervision === 'object'
    ? obj.auto_supervision
    : {};

  let status = normalizeTaskStatus(obj.status, stages);
  let downgradedFromCompleted = false;
  if (status === 'completed' && stages.length > 0) {
    if (stages.some((st) => st.status === 'running')) {
      status = 'running';
      downgradedFromCompleted = true;
    } else if (stages.some((st) => st.status === 'failed')) {
      status = 'failed';
      downgradedFromCompleted = true;
    } else if (stages.some((st) => st.status === 'blocked')) {
      status = 'waiting_human';
      downgradedFromCompleted = true;
    } else if (stages.some((st) => st.status === 'pending')) {
      const hasPendingSchedule = stages.some(
        (st) => st.status === 'pending' && Boolean(st.start_iso || st.eta_iso),
      );
      if (Boolean(rawAuto.has_timer_or_cron) || hasPendingSchedule) {
        status = 'queued';
      } else if (Boolean(rawHi.needed)) {
        status = 'waiting_human';
      } else {
        status = 'queued';
      }
      downgradedFromCompleted = true;
    }
  }

  const rawMetrics = obj.metrics && typeof obj.metrics === 'object' ? obj.metrics : {};
  const metrics = {
    current_step: toFiniteNumber(rawMetrics.current_step),
    total_steps: toFiniteNumber(rawMetrics.total_steps),
    unit: normalizeNullableString(rawMetrics.unit),
    speed: normalizeNullableString(rawMetrics.speed),
    key_metric: normalizeNullableString(rawMetrics.key_metric),
  };

  let overallProgressPct = clampPct(obj.overall_progress_pct);
  if (overallProgressPct === null && status === 'completed') {
    overallProgressPct = 100;
  } else if (
    downgradedFromCompleted
    && (overallProgressPct === null || overallProgressPct >= 100)
  ) {
    const activeStages = stages.filter((st) => st.status !== 'skipped');
    if (activeStages.length > 0) {
      const allHavePositiveDuration = activeStages.every(
        (st) => typeof st.duration_hours === 'number' && st.duration_hours > 0,
      );
      let computedPct;
      if (allHavePositiveDuration) {
        let weightedSum = 0;
        let totalDur = 0;
        for (const st of activeStages) {
          const stPct = st.status === 'done' ? 100 : (st.progress_pct ?? 0);
          weightedSum += stPct * st.duration_hours;
          totalDur += st.duration_hours;
        }
        computedPct = totalDur > 0 ? weightedSum / totalDur : 0;
      } else {
        let sum = 0;
        for (const st of activeStages) {
          const stPct = st.status === 'done' ? 100 : (st.progress_pct ?? 0);
          sum += stPct;
        }
        computedPct = sum / activeStages.length;
      }
      overallProgressPct = Math.min(99, clampPct(computedPct) ?? 0);
    } else {
      overallProgressPct = 99;
    }
  }

  const reportedAtIso = normalizeIsoOrNull(obj.reported_at) || nowIso;
  const reportedAtMs = Date.parse(reportedAtIso) || nowMs;

  let overallEtaIso = normalizeIsoOrNull(obj.overall_eta_iso);
  const nonDoneStages = stages.filter(
    (st) => st.status === 'running' || st.status === 'pending' || st.status === 'blocked',
  );
  const sanitizeOverallEta = status === 'running'
    || ((status === 'queued' || status === 'waiting_human') && nonDoneStages.length > 0);

  if (sanitizeOverallEta) {
    let maxNonDoneEtaIso = null;
    let maxNonDoneEtaMs = -Infinity;
    for (const st of nonDoneStages) {
      if (!st.eta_iso) continue;
      const ms = Date.parse(st.eta_iso);
      if (!Number.isNaN(ms) && ms > maxNonDoneEtaMs) {
        maxNonDoneEtaMs = ms;
        maxNonDoneEtaIso = st.eta_iso;
      }
    }
    const overallEtaMs = overallEtaIso ? Date.parse(overallEtaIso) : Number.NaN;
    const hasUnknownNonDoneStage = nonDoneStages.some((st) => !st.eta_iso);

    if (maxNonDoneEtaIso && (Number.isNaN(overallEtaMs) || overallEtaMs < maxNonDoneEtaMs)) {
      overallEtaIso = maxNonDoneEtaIso;
    } else if (!Number.isNaN(overallEtaMs) && overallEtaMs <= reportedAtMs && hasUnknownNonDoneStage) {
      // Prevent bogus past ETA copied from an earlier completed stage when active/pending/blocked stages have unknown ETA
      overallEtaIso = null;
    }
  } else if (!overallEtaIso && stages.length > 0) {
    // Fallback to the last stage with an eta_iso if top-level overall_eta_iso was omitted (non-running tasks)
    for (let i = stages.length - 1; i >= 0; i -= 1) {
      if (stages[i].eta_iso && stages[i].status !== 'skipped') {
        overallEtaIso = stages[i].eta_iso;
        break;
      }
    }
  }

  const hiNeeded = Boolean(rawHi.needed) || status === 'waiting_human';
  let hiEtaIso = normalizeIsoOrNull(rawHi.eta_iso);
  let hiStageId = normalizeNullableString(rawHi.stage_id);
  if (hiNeeded && !hiEtaIso) {
    // Try to infer from the first stage flagged with needs_human_after
    const flagged = stages.find((st) => st.needs_human_after && st.status !== 'done' && st.eta_iso);
    if (flagged) {
      hiEtaIso = flagged.eta_iso;
      if (!hiStageId) hiStageId = flagged.id;
    }
  }

  const human_intervention = {
    needed: hiNeeded,
    urgency: normalizeUrgency(rawHi.urgency, hiNeeded, hiEtaIso, nowMs),
    eta_iso: hiEtaIso,
    eta_window: normalizeNullableString(rawHi.eta_window),
    stage_id: hiStageId,
    reason: normalizeString(rawHi.reason, ''),
    decision_options: normalizeDecisionOptions(rawHi.decision_options),
  };

  const auto_supervision = {
    has_timer_or_cron: Boolean(rawAuto.has_timer_or_cron),
    description: normalizeString(rawAuto.description, ''),
  };

  return {
    schema_version: SCHEMA_VERSION,
    reported_at: reportedAtIso,
    task_name: normalizeString(obj.task_name, ''),
    project: normalizeString(obj.project, ''),
    status,
    summary: normalizeString(obj.summary, ''),
    gpu_indices: normalizeGpuIndices(obj.gpu_indices),
    overall_progress_pct: overallProgressPct,
    overall_eta_iso: overallEtaIso,
    overall_eta_range: normalizeNullableString(obj.overall_eta_range),
    confidence: normalizeConfidence(obj.confidence),
    metrics,
    stages,
    human_intervention,
    auto_supervision,
    risks_or_notes: normalizeString(obj.risks_or_notes, ''),
  };
}

export function parseAiReport(rawText, fallbackNowIso) {
  const nowIso = normalizeIsoOrNull(fallbackNowIso) || formatLocalIso();

  if (rawText && typeof rawText === 'object' && !Array.isArray(rawText)) {
    const unwrapped = unwrapEnvelopeIfNeeded(rawText);
    if (unwrapped) {
      return {
        ok: true,
        report: normalizeReport(unwrapped, nowIso),
        error: null,
        extractMethod: 'object',
      };
    }
    return {
      ok: false,
      report: null,
      error: 'Input object does not contain recognizable report fields',
      extractMethod: null,
    };
  }

  if (typeof rawText !== 'string' || !rawText.trim()) {
    return {
      ok: false,
      report: null,
      error: 'Empty AI response text',
      extractMethod: null,
    };
  }

  const extracted = extractObjectFromString(rawText);
  if (!extracted) {
    return {
      ok: false,
      report: null,
      error: 'Failed to locate or parse JSON training report in AI response',
      extractMethod: null,
    };
  }

  return {
    ok: true,
    report: normalizeReport(extracted.obj, nowIso),
    error: null,
    extractMethod: extracted.method,
  };
}
