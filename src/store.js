import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PROMPT_TEMPLATE,
  formatLocalIso,
  makePaneKey,
  sanitizeTaskId,
} from './schema.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_DATA_DIR = path.join(PROJECT_ROOT, 'data');

export function getDefaultConfig() {
  return {
    pollIntervalSec: 15,
    alertLeadMinutes: 60,
    promptTemplate: DEFAULT_PROMPT_TEMPLATE,
    servers: [],
    pinnedPanes: [],
  };
}

export function getDefaultAssistantState() {
  return {
    activeSessionId: null,
    autoResume: true,
    terminalConversationId: null,
    sessions: [],
  };
}

export function getDefaultState() {
  return {
    reports: {},
    interventionStates: {},
    lastAutoQueryAt: {},
    assistant: getDefaultAssistantState(),
  };
}

export function ensureDir(dirPath, mode) {
  fs.mkdirSync(dirPath, { recursive: true, ...(mode !== undefined ? { mode } : {}) });
  if (mode !== undefined) {
    try {
      fs.chmodSync(dirPath, mode);
    } catch {
      // Ignore chmod error on filesystems that don't support POSIX modes
    }
  }
  return dirPath;
}

export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${rand}.tmp`);
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o644 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

export function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function parseSshConfig(configPath = path.join(os.homedir(), '.ssh', 'config')) {
  try {
    if (!fs.existsSync(configPath)) return [];
    const content = fs.readFileSync(configPath, 'utf8');
    const seen = new Set();
    const hosts = [];

    for (const rawLine of content.split(/\r?\n/)) {
      // Strip comments
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;

      const match = line.match(/^Host(?:\s+|=)(.+)$/i);
      if (!match) continue;

      const tokens = match[1].trim().split(/\s+/);
      for (const token of tokens) {
        const host = token.trim();
        if (!host) continue;
        // Skip wildcard/negated host patterns
        if (/[*?!]/.test(host)) continue;
        if (!seen.has(host)) {
          seen.add(host);
          hosts.push(host);
        }
      }
    }

    return hosts;
  } catch {
    return [];
  }
}

function normalizeServerEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const host = String(entry.host ?? '').trim();
  if (!host) return null;
  return {
    host,
    label: String(entry.label ?? '').trim() || host,
    enabled: entry.enabled !== false,
  };
}

function normalizeGpuHints(raw) {
  if (!Array.isArray(raw)) return [];
  const set = new Set();
  for (const v of raw) {
    const n = Number(v);
    if (Number.isInteger(n) && n >= 0 && n < 32) {
      set.add(n);
    }
  }
  return Array.from(set).sort((a, b) => a - b);
}

function normalizePinnedPaneEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const host = String(entry.host ?? '').trim();
  const target = String(entry.target ?? '').trim();
  if (!host || !target) return null;
  const taskId = sanitizeTaskId(entry.taskId);
  const autoMin = Number(entry.autoQueryMinutes);
  const taskScope = typeof entry.taskScope === 'string' ? entry.taskScope.trim().slice(0, 600) : '';
  const gpuHints = normalizeGpuHints(entry.gpuHints);
  const trainTarget = typeof entry.trainTarget === 'string' ? entry.trainTarget.trim().slice(0, 120) : '';
  const out = {
    paneKey: makePaneKey(host, target, taskId),
    host,
    target,
    label: String(entry.label ?? '').trim() || target,
    autoQueryMinutes: Number.isFinite(autoMin) && autoMin > 0 ? Math.round(autoMin) : 0,
  };
  if (taskId) out.taskId = taskId;
  if (taskScope) out.taskScope = taskScope;
  if (gpuHints.length > 0) out.gpuHints = gpuHints;
  if (trainTarget) out.trainTarget = trainTarget;
  return out;
}

function normalizeConfig(raw) {
  const defaults = getDefaultConfig();
  if (!raw || typeof raw !== 'object') return defaults;

  const pollSec = Number(raw.pollIntervalSec);
  const leadMin = Number(raw.alertLeadMinutes);

  const servers = Array.isArray(raw.servers)
    ? raw.servers.map(normalizeServerEntry).filter(Boolean)
    : defaults.servers;

  // Deduplicate servers by host
  const uniqueServers = [];
  const serverSet = new Set();
  for (const s of servers) {
    if (!serverSet.has(s.host)) {
      serverSet.add(s.host);
      uniqueServers.push(s);
    }
  }

  const pinnedPanes = Array.isArray(raw.pinnedPanes)
    ? raw.pinnedPanes.map(normalizePinnedPaneEntry).filter(Boolean)
    : defaults.pinnedPanes;

  // Deduplicate pinned panes by paneKey
  const uniquePanes = [];
  const paneSet = new Set();
  for (const p of pinnedPanes) {
    if (!paneSet.has(p.paneKey)) {
      paneSet.add(p.paneKey);
      uniquePanes.push(p);
    }
  }

  return {
    pollIntervalSec: Number.isFinite(pollSec)
      ? Math.max(5, Math.min(3600, Math.round(pollSec)))
      : defaults.pollIntervalSec,
    alertLeadMinutes: Number.isFinite(leadMin)
      ? Math.max(1, Math.min(10080, Math.round(leadMin)))
      : defaults.alertLeadMinutes,
    promptTemplate: typeof raw.promptTemplate === 'string' && raw.promptTemplate.trim()
      ? raw.promptTemplate
      : DEFAULT_PROMPT_TEMPLATE,
    servers: uniqueServers,
    pinnedPanes: uniquePanes,
  };
}

function normalizeAssistantMessage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const role = raw.role === 'user' || raw.role === 'assistant' ? raw.role : 'assistant';
  const msg = {
    id: String(raw.id ?? '').trim() || `msg_${crypto.randomBytes(6).toString('hex')}`,
    role,
    text: String(raw.text ?? ''),
    ts: String(raw.ts ?? '').trim() || formatLocalIso(),
  };
  if (typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs)) {
    msg.durationMs = Math.max(0, Math.round(raw.durationMs));
  }
  if (Array.isArray(raw.toolSteps) && raw.toolSteps.length > 0) {
    msg.toolSteps = structuredClone(raw.toolSteps);
  }
  if (raw.touchedFrontend !== undefined) {
    msg.touchedFrontend = Boolean(raw.touchedFrontend);
  }
  if (raw.touchedBackend !== undefined) {
    msg.touchedBackend = Boolean(raw.touchedBackend);
  }
  if (raw.cancelled) {
    msg.cancelled = true;
  }
  if (raw.error !== undefined && raw.error !== null && String(raw.error).trim()) {
    msg.error = String(raw.error);
  }
  return msg;
}

function normalizeAssistantSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? '').trim();
  if (!id) return null;
  const nowIso = formatLocalIso();
  const convId = raw.conversationId !== undefined && raw.conversationId !== null
    ? String(raw.conversationId).trim() || null
    : null;
  const messages = Array.isArray(raw.messages)
    ? raw.messages.map(normalizeAssistantMessage).filter(Boolean).slice(-200)
    : [];
  return {
    id,
    conversationId: convId,
    title: String(raw.title ?? '').trim() || (convId ? `续接 ${convId.slice(0, 8)}` : '新会话'),
    createdAt: String(raw.createdAt ?? '').trim() || nowIso,
    updatedAt: String(raw.updatedAt ?? '').trim() || nowIso,
    messages,
  };
}

function normalizeAssistantState(raw) {
  const defaults = getDefaultAssistantState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const sessions = Array.isArray(raw.sessions)
    ? raw.sessions.map(normalizeAssistantSession).filter(Boolean).slice(0, 50)
    : [];
  const rawActive = typeof raw.activeSessionId === 'string' ? raw.activeSessionId.trim() : null;
  const activeSessionId = rawActive && sessions.some((s) => s.id === rawActive)
    ? rawActive
    : (sessions[0]?.id ?? null);
  const rawTermConvId = typeof raw.terminalConversationId === 'string'
    ? raw.terminalConversationId.trim() || null
    : null;
  return {
    activeSessionId,
    autoResume: raw.autoResume !== false,
    terminalConversationId: rawTermConvId,
    sessions,
  };
}

function normalizeState(raw) {
  const defaults = getDefaultState();
  if (!raw || typeof raw !== 'object') return defaults;
  return {
    reports: raw.reports && typeof raw.reports === 'object' && !Array.isArray(raw.reports)
      ? { ...raw.reports }
      : {},
    interventionStates:
      raw.interventionStates && typeof raw.interventionStates === 'object' && !Array.isArray(raw.interventionStates)
        ? { ...raw.interventionStates }
        : {},
    lastAutoQueryAt:
      raw.lastAutoQueryAt && typeof raw.lastAutoQueryAt === 'object' && !Array.isArray(raw.lastAutoQueryAt)
        ? { ...raw.lastAutoQueryAt }
        : {},
    assistant: normalizeAssistantState(raw.assistant),
  };
}

export function createStore(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || DEFAULT_DATA_DIR);
  const sshCtlDir = path.join(dataDir, 'ssh_ctl');
  const configPath = path.join(dataDir, 'config.json');
  const statePath = path.join(dataDir, 'state.json');
  const sshConfigPath =
    options.sshConfigPath || process.env.SSH_CONFIG_PATH || path.join(os.homedir(), '.ssh', 'config');

  ensureDir(dataDir, 0o755);
  ensureDir(sshCtlDir, 0o700);

  let config;
  const loadedConfig = readJsonSafe(configPath);
  if (loadedConfig) {
    config = normalizeConfig(loadedConfig);
  } else {
    config = getDefaultConfig();
    atomicWriteJson(configPath, config);
  }

  let state;
  const loadedState = readJsonSafe(statePath);
  if (loadedState) {
    state = normalizeState(loadedState);
  } else {
    state = getDefaultState();
    atomicWriteJson(statePath, state);
  }

  function persistConfig() {
    atomicWriteJson(configPath, config);
  }

  function persistState() {
    atomicWriteJson(statePath, state);
  }

  function getPublicConfig() {
    return {
      pollIntervalSec: config.pollIntervalSec,
      alertLeadMinutes: config.alertLeadMinutes,
      defaultPromptTemplate: DEFAULT_PROMPT_TEMPLATE,
      promptTemplate: config.promptTemplate,
      servers: config.servers.map((s) => ({ ...s })),
      pinnedPanes: config.pinnedPanes.map((p) => ({ ...p })),
    };
  }

  function getStateSnapshot() {
    return {
      reports: structuredClone(state.reports),
      interventionStates: structuredClone(state.interventionStates),
      lastAutoQueryAt: { ...state.lastAutoQueryAt },
      assistant: structuredClone(state.assistant),
    };
  }

  return {
    dataDir,
    sshCtlDir,
    configPath,
    statePath,

    getConfig: getPublicConfig,
    getState: getStateSnapshot,
    getSshConfigHosts: () => parseSshConfig(sshConfigPath),

    addServer({ host, label, enabled = true }) {
      const cleanHost = String(host ?? '').trim();
      if (!cleanHost) throw new Error('host is required');
      const cleanLabel = String(label ?? '').trim() || cleanHost;
      const idx = config.servers.findIndex((s) => s.host === cleanHost);
      const entry = { host: cleanHost, label: cleanLabel, enabled: enabled !== false };
      if (idx >= 0) {
        config.servers[idx] = { ...config.servers[idx], ...entry };
      } else {
        config.servers.push(entry);
      }
      persistConfig();
      return { server: { ...entry }, config: getPublicConfig() };
    },

    removeServer(host) {
      const cleanHost = String(host ?? '').trim();
      const before = config.servers.length;
      config.servers = config.servers.filter((s) => s.host !== cleanHost);
      config.pinnedPanes = config.pinnedPanes.filter((p) => p.host !== cleanHost);
      const removed = config.servers.length !== before;
      persistConfig();
      return { removed, config: getPublicConfig() };
    },

    reorderServers(hosts) {
      if (!Array.isArray(hosts)) {
        throw new Error('hosts must be an array');
      }
      const byHost = new Map(config.servers.map((s) => [s.host, s]));
      const ordered = [];
      const seen = new Set();

      for (const raw of hosts) {
        const cleanHost = String(raw ?? '').trim();
        if (!cleanHost || seen.has(cleanHost)) continue;
        const entry = byHost.get(cleanHost);
        if (!entry) continue;
        seen.add(cleanHost);
        ordered.push(entry);
      }

      for (const entry of config.servers) {
        if (!seen.has(entry.host)) {
          seen.add(entry.host);
          ordered.push(entry);
        }
      }

      config.servers = ordered;
      persistConfig();
      return config.servers.map((s) => ({ ...s }));
    },

    pinPane({
      host,
      target,
      taskId,
      label,
      autoQueryMinutes = 0,
      taskScope,
      gpuHints,
      trainTarget,
    }) {
      const cleanHost = String(host ?? '').trim();
      const cleanTarget = String(target ?? '').trim();
      if (!cleanHost || !cleanTarget) {
        throw new Error('host and target are required');
      }

      // Ensure host is registered in servers list so telemetry polls it
      if (!config.servers.some((s) => s.host === cleanHost)) {
        config.servers.push({ host: cleanHost, label: cleanHost, enabled: true });
      }

      const cleanTaskId = sanitizeTaskId(taskId);
      const paneKey = makePaneKey(cleanHost, cleanTarget, cleanTaskId);
      const autoMin = Number(autoQueryMinutes);
      const cleanAuto = Number.isFinite(autoMin) && autoMin > 0 ? Math.round(autoMin) : 0;
      const idx = config.pinnedPanes.findIndex((p) => p.paneKey === paneKey);

      const cleanScope = taskScope !== undefined
        ? String(taskScope ?? '').trim().slice(0, 600)
        : undefined;
      const cleanGpus = gpuHints !== undefined
        ? normalizeGpuHints(gpuHints)
        : undefined;
      const cleanTrainTarget = trainTarget !== undefined
        ? String(trainTarget ?? '').trim().slice(0, 120)
        : undefined;

      let entry;
      if (idx >= 0) {
        const existing = config.pinnedPanes[idx];
        entry = {
          paneKey,
          host: cleanHost,
          target: cleanTarget,
          label: label !== undefined && String(label).trim()
            ? String(label).trim()
            : existing.label,
          autoQueryMinutes: autoQueryMinutes !== undefined ? cleanAuto : existing.autoQueryMinutes,
        };
        if (cleanTaskId) entry.taskId = cleanTaskId;
        const nextScope = cleanScope !== undefined ? cleanScope : existing.taskScope;
        if (nextScope) entry.taskScope = nextScope;
        const nextGpus = cleanGpus !== undefined ? cleanGpus : existing.gpuHints;
        if (Array.isArray(nextGpus) && nextGpus.length > 0) entry.gpuHints = [...nextGpus];
        const nextTrain = cleanTrainTarget !== undefined ? cleanTrainTarget : existing.trainTarget;
        if (nextTrain) entry.trainTarget = nextTrain;
        config.pinnedPanes[idx] = entry;
      } else {
        entry = {
          paneKey,
          host: cleanHost,
          target: cleanTarget,
          label: String(label ?? '').trim() || cleanTarget,
          autoQueryMinutes: cleanAuto,
        };
        if (cleanTaskId) entry.taskId = cleanTaskId;
        if (cleanScope) entry.taskScope = cleanScope;
        if (Array.isArray(cleanGpus) && cleanGpus.length > 0) entry.gpuHints = cleanGpus;
        if (cleanTrainTarget) entry.trainTarget = cleanTrainTarget;
        config.pinnedPanes.push(entry);
      }

      persistConfig();
      return { pane: structuredClone(entry), config: getPublicConfig() };
    },

    updatePane({ paneKey, label, autoQueryMinutes, taskScope, gpuHints, trainTarget }) {
      const cleanKey = String(paneKey ?? '').trim();
      const idx = config.pinnedPanes.findIndex((p) => p.paneKey === cleanKey);
      if (idx === -1) return null;
      const existing = config.pinnedPanes[idx];
      const next = structuredClone(existing);
      if (label !== undefined) {
        const trimmed = String(label).trim();
        if (trimmed) next.label = trimmed;
      }
      if (autoQueryMinutes !== undefined) {
        const n = Number(autoQueryMinutes);
        next.autoQueryMinutes = Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
      }
      if (taskScope !== undefined) {
        const trimmed = String(taskScope ?? '').trim().slice(0, 600);
        if (trimmed) next.taskScope = trimmed;
        else delete next.taskScope;
      }
      if (gpuHints !== undefined) {
        const normalized = normalizeGpuHints(gpuHints);
        if (normalized.length > 0) next.gpuHints = normalized;
        else delete next.gpuHints;
      }
      if (trainTarget !== undefined) {
        const trimmed = String(trainTarget ?? '').trim().slice(0, 120);
        if (trimmed) next.trainTarget = trimmed;
        else delete next.trainTarget;
      }
      config.pinnedPanes[idx] = next;
      persistConfig();
      return { pane: structuredClone(next), config: getPublicConfig() };
    },

    unpinPane(paneKey) {
      const cleanKey = String(paneKey ?? '').trim();
      const before = config.pinnedPanes.length;
      config.pinnedPanes = config.pinnedPanes.filter((p) => p.paneKey !== cleanKey);
      const removed = config.pinnedPanes.length !== before;
      persistConfig();
      return { removed, config: getPublicConfig() };
    },

    reorderPinnedPanes(paneKeys) {
      if (!Array.isArray(paneKeys)) {
        throw new Error('paneKeys must be an array');
      }
      const byKey = new Map(config.pinnedPanes.map((p) => [p.paneKey, p]));
      const ordered = [];
      const seen = new Set();

      for (const raw of paneKeys) {
        const cleanKey = String(raw ?? '').trim();
        if (!cleanKey || seen.has(cleanKey)) continue;
        const entry = byKey.get(cleanKey);
        if (!entry) continue;
        seen.add(cleanKey);
        ordered.push(entry);
      }

      for (const entry of config.pinnedPanes) {
        if (!seen.has(entry.paneKey)) {
          seen.add(entry.paneKey);
          ordered.push(entry);
        }
      }

      config.pinnedPanes = ordered;
      persistConfig();
      return config.pinnedPanes.map((p) => ({ ...p }));
    },

    updateSettings({ pollIntervalSec, alertLeadMinutes, promptTemplate } = {}) {
      if (pollIntervalSec !== undefined) {
        const n = Number(pollIntervalSec);
        if (!Number.isFinite(n) || n < 5 || n > 3600) {
          throw new Error('pollIntervalSec must be a number between 5 and 3600');
        }
        config.pollIntervalSec = Math.round(n);
      }
      if (alertLeadMinutes !== undefined) {
        const n = Number(alertLeadMinutes);
        if (!Number.isFinite(n) || n < 1 || n > 10080) {
          throw new Error('alertLeadMinutes must be a number between 1 and 10080');
        }
        config.alertLeadMinutes = Math.round(n);
      }
      if (promptTemplate !== undefined) {
        const tpl = String(promptTemplate);
        if (!tpl.trim()) {
          throw new Error('promptTemplate cannot be empty');
        }
        config.promptTemplate = tpl;
      }
      persistConfig();
      return getPublicConfig();
    },

    resetPromptTemplate() {
      config.promptTemplate = DEFAULT_PROMPT_TEMPLATE;
      persistConfig();
      return getPublicConfig();
    },

    setReport(paneKey, envelope) {
      const cleanKey = String(paneKey ?? '').trim();
      if (!cleanKey) return;
      state.reports[cleanKey] = structuredClone(envelope);
      persistState();
    },

    getReport(paneKey) {
      return state.reports[paneKey] ? structuredClone(state.reports[paneKey]) : null;
    },

    setInterventionState(paneKey, nextState) {
      const cleanKey = String(paneKey ?? '').trim();
      if (!cleanKey) return null;
      const entry = {
        status: nextState.status,
        snoozeUntil: nextState.snoozeUntil ?? null,
        note: String(nextState.note ?? '').trim(),
        updatedAt: nextState.updatedAt || formatLocalIso(),
        forEtaIso: nextState.forEtaIso ?? null,
      };
      state.interventionStates[cleanKey] = entry;
      persistState();
      return { ...entry };
    },

    setLastAutoQueryAt(paneKey, isoString = formatLocalIso()) {
      const cleanKey = String(paneKey ?? '').trim();
      if (!cleanKey) return;
      state.lastAutoQueryAt[cleanKey] = isoString;
      persistState();
    },

    getAssistantState() {
      return structuredClone(state.assistant);
    },

    createAssistantSession({ title, conversationId = null } = {}) {
      const nowIso = formatLocalIso();
      const convId = conversationId !== undefined && conversationId !== null
        ? String(conversationId).trim() || null
        : null;
      const cleanTitle = String(title ?? '').trim()
        || (convId ? `续接 ${convId.slice(0, 8)}` : '新会话');
      const session = {
        id: `sess_${crypto.randomBytes(6).toString('hex')}`,
        conversationId: convId,
        title: cleanTitle,
        createdAt: nowIso,
        updatedAt: nowIso,
        messages: [],
      };
      state.assistant.sessions.unshift(session);
      if (state.assistant.sessions.length > 50) {
        state.assistant.sessions = state.assistant.sessions.slice(0, 50);
      }
      state.assistant.activeSessionId = session.id;
      persistState();
      return {
        session: structuredClone(session),
        assistant: structuredClone(state.assistant),
      };
    },

    selectAssistantSession(sessionId) {
      const cleanId = String(sessionId ?? '').trim();
      const session = state.assistant.sessions.find((s) => s.id === cleanId);
      if (!session) return null;
      state.assistant.activeSessionId = session.id;
      persistState();
      return {
        session: structuredClone(session),
        assistant: structuredClone(state.assistant),
      };
    },

    updateAssistantSession(sessionId, patch = {}) {
      const cleanId = String(sessionId ?? '').trim();
      const session = state.assistant.sessions.find((s) => s.id === cleanId);
      if (!session) return null;
      if (patch.conversationId !== undefined) {
        session.conversationId = patch.conversationId !== null
          ? String(patch.conversationId).trim() || null
          : null;
      }
      if (patch.title !== undefined) {
        const t = String(patch.title).trim();
        if (t) session.title = t;
      }
      session.updatedAt = formatLocalIso();
      persistState();
      return {
        session: structuredClone(session),
        assistant: structuredClone(state.assistant),
      };
    },

    appendAssistantMessage(sessionId, rawMessage) {
      const cleanId = String(sessionId ?? '').trim();
      const session = state.assistant.sessions.find((s) => s.id === cleanId);
      if (!session) return null;
      const msg = normalizeAssistantMessage(rawMessage);
      if (!msg) return null;
      session.messages.push(msg);
      if (session.messages.length > 200) {
        session.messages = session.messages.slice(-200);
      }
      if (
        msg.role === 'user'
        && (session.title === '新会话' || session.title === '新建会话' || !session.title)
      ) {
        const snippet = msg.text.replace(/\s+/g, ' ').trim().slice(0, 28);
        if (snippet) session.title = snippet;
      }
      session.updatedAt = msg.ts || formatLocalIso();
      persistState();
      return {
        message: structuredClone(msg),
        session: structuredClone(session),
        assistant: structuredClone(state.assistant),
      };
    },

    setAssistantAutoResume(enabled) {
      state.assistant.autoResume = Boolean(enabled);
      persistState();
      return structuredClone(state.assistant);
    },

    getTerminalConversationId() {
      return state.assistant.terminalConversationId || null;
    },

    setTerminalConversationId(convId) {
      const cleanId = convId !== undefined && convId !== null
        ? String(convId).trim() || null
        : null;
      state.assistant.terminalConversationId = cleanId;
      persistState();
      return cleanId;
    },
  };
}
