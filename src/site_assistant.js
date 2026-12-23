// Built-in Webpage Manager AI (`agy`) backend runner for Training Pulse.
// Supports starting a brand-new `agy` conversation or auto-resuming an existing conversation by ID,
// streaming live NDJSON step/tool/delta events, single-flight execution with clean cancellation,
// and automatic detection of edited frontend (`public/`) vs backend (`src/`, `package.json`) files.

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_LINE_BUFFER_BYTES = 8 * 1024 * 1024;
const DEFAULT_WORKSPACE_DIR = path.resolve(process.cwd());

const IGNORED_SCAN_DIRS = new Set(['node_modules', '.git', 'data', '.next', 'dist']);

/**
 * Build the workspace guidance header prepended ONLY when starting a brand-new conversation (`!conversationId`).
 */
export function buildNewConversationPrompt(userPrompt, workspaceDir = DEFAULT_WORKSPACE_DIR) {
  const cleanUser = String(userPrompt ?? '').trim();
  return [
    '[系统背景 — Training Pulse 网页管理 AI]',
    `你是 Training Pulse 控制台的内置网页管理 AI，当前工作目录为 ${workspaceDir}。`,
    '- 前端代码位于 `public/`（`index.html`、`css/app.css`、`js/*.js`）；后端代码位于 `src/`（`server.js`、`store.js`、`schema.js`、`ssh_collector.js`、`ai_querier.js`、`site_assistant.js`）及 `package.json`。',
    '- 修改任何 `.js` 文件后，务必执行 `node --check <file>` 确认语法无误。',
    '- 严格禁止向用户远端 GPU 训练服务器或 tmux 窗格发送按键、终止进程或改动训练任务。',
    '- 回复请保持简洁清晰（中文），并在完成改动后明确说明：仅修改 `public/*` 时直接刷新浏览器即可生效；若修改了 `src/*` 或 `package.json`，需要重启服务生效。',
    '',
    '用户请求：',
    cleanUser,
  ].join('\n');
}

/**
 * Snapshot mtimes and sizes for `public/`, `src/`, and `package.json` under `workspaceDir`.
 * Exported as a pure helper for testing and deterministic edit detection.
 */
export function snapshotWorkspaceFiles(workspaceDir) {
  const map = new Map();
  if (!workspaceDir || !fs.existsSync(workspaceDir)) return map;

  const walk = (absDir, relPrefix) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (IGNORED_SCAN_DIRS.has(ent.name)) continue;
      const absPath = path.join(absDir, ent.name);
      const relPath = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(absPath, relPath);
      } else if (ent.isFile()) {
        try {
          const st = fs.statSync(absPath);
          map.set(relPath, { mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          // ignore transient file
        }
      }
    }
  };

  for (const sub of ['public', 'src']) {
    const absSub = path.join(workspaceDir, sub);
    if (fs.existsSync(absSub)) {
      walk(absSub, sub);
    }
  }
  const pkgPath = path.join(workspaceDir, 'package.json');
  try {
    const st = fs.statSync(pkgPath);
    if (st.isFile()) {
      map.set('package.json', { mtimeMs: st.mtimeMs, size: st.size });
    }
  } catch {
    // ignore
  }

  return map;
}

/**
 * Compare two workspace file snapshots and classify whether frontend (`public/`) or backend (`src/`, `package.json`) files changed.
 */
export function diffWorkspaceSnapshots(beforeMap, afterMap) {
  const changedFiles = [];
  const before = beforeMap instanceof Map ? beforeMap : new Map();
  const after = afterMap instanceof Map ? afterMap : new Map();

  for (const [rel, cur] of after.entries()) {
    const prev = before.get(rel);
    if (!prev || prev.mtimeMs !== cur.mtimeMs || prev.size !== cur.size) {
      changedFiles.push(rel);
    }
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) {
      changedFiles.push(rel);
    }
  }

  changedFiles.sort();
  const touchedFrontend = changedFiles.some((f) => f === 'public' || f.startsWith('public/'));
  const touchedBackend = changedFiles.some(
    (f) => f === 'package.json' || f === 'src' || f.startsWith('src/'),
  );

  return { changedFiles, touchedFrontend, touchedBackend };
}

/**
 * Extract tool name / file path hints from a `stream-json` `step_update` object.
 */
function extractToolInfo(su) {
  if (!su || typeof su !== 'object') return null;
  const stepType = String(su.step_type || su.stepType || '').toLowerCase();

  let toolName = null;
  if (typeof su.tool_name === 'string' && su.tool_name.trim()) toolName = su.tool_name.trim();
  else if (typeof su.toolName === 'string' && su.toolName.trim()) toolName = su.toolName.trim();
  else if (typeof su.tool === 'string' && su.tool.trim()) toolName = su.tool.trim();
  else if (su.tool_call && typeof su.tool_call === 'object' && su.tool_call.name) {
    toolName = String(su.tool_call.name).trim();
  } else if (Array.isArray(su.tool_calls) && su.tool_calls.length > 0 && su.tool_calls[0]?.name) {
    toolName = String(su.tool_calls[0].name).trim();
  } else if (
    stepType &&
    !['user_input', 'agent_response', 'system_message', 'thinking', 'planner_response', 'generic'].includes(stepType)
  ) {
    toolName = stepType;
  }

  if (!toolName) return null;

  // Gather any file path strings mentioned in tool args/summary
  const rawBlob = JSON.stringify(su);
  const paths = [];
  for (const m of rawBlob.matchAll(/(?:public|src)\/[a-zA-Z0-9._/-]+|package\.json/g)) {
    if (!paths.includes(m[0])) paths.push(m[0]);
  }
  return { toolName, paths };
}

/**
 * Parse a single NDJSON line emitted by `agy --output-format stream-json`.
 * Returns a normalized structured event or `null` for non-JSON lines (e.g. CLI warnings).
 */
export function parseStreamJsonLine(rawLine) {
  const line = String(rawLine ?? '').trim();
  if (!line || !line.startsWith('{')) return null;

  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;

  const eventKind = String(obj.event || obj.type || '').toLowerCase();

  // 1. init event: {"event":"init","conversation_id":"...","init":{"model":"...","cwd":"..."}}
  if (eventKind === 'init') {
    const conversationId = obj.conversation_id || obj.conversationId || obj.init?.conversation_id || null;
    const model = obj.init?.model || obj.model || null;
    return {
      kind: 'init',
      conversationId: conversationId ? String(conversationId) : null,
      model: model ? String(model) : null,
    };
  }

  // 2. step_update event: {"event":"step_update","step_update":{...}}
  if (eventKind === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
    const su = obj.step_update;
    const conversationId = su.conversation_id || su.conversationId || obj.conversation_id || null;
    const stepIndex = typeof su.step_index === 'number' ? su.step_index : null;
    const state = String(su.state || '').toUpperCase();
    const stepType = String(su.step_type || su.stepType || '').toLowerCase();
    const textDelta = typeof su.text_delta === 'string'
      ? su.text_delta
      : (typeof su.delta === 'string' ? su.delta : '');
    const toolInfo = extractToolInfo(su);

    return {
      kind: 'step_update',
      conversationId: conversationId ? String(conversationId) : null,
      stepIndex,
      state,
      stepType,
      textDelta,
      toolName: toolInfo?.toolName || null,
      toolPaths: toolInfo?.paths || [],
    };
  }

  // 3. result event: {"event":"result","result":{"conversation_id":"...","status":"SUCCESS","response":"...","error":"..."}}
  if (eventKind === 'result' && obj.result && typeof obj.result === 'object') {
    const r = obj.result;
    const conversationId = r.conversation_id || r.conversationId || obj.conversation_id || null;
    return {
      kind: 'result',
      conversationId: conversationId ? String(conversationId) : null,
      status: String(r.status || '').toUpperCase(),
      response: typeof r.response === 'string' ? r.response : '',
      error: r.error ? String(r.error) : null,
      durationSeconds: typeof r.duration_seconds === 'number' ? r.duration_seconds : null,
      numTurns: typeof r.num_turns === 'number' ? r.num_turns : null,
    };
  }

  // Fallback: single-line JSON result envelope (if agy emits --output-format json on error)
  if (obj.status && (obj.response !== undefined || obj.error !== undefined)) {
    const conversationId = obj.conversation_id || obj.conversationId || null;
    return {
      kind: 'result',
      conversationId: conversationId ? String(conversationId) : null,
      status: String(obj.status || '').toUpperCase(),
      response: typeof obj.response === 'string' ? obj.response : '',
      error: obj.error ? String(obj.error) : null,
      durationSeconds: typeof obj.duration_seconds === 'number' ? obj.duration_seconds : null,
      numTurns: typeof obj.num_turns === 'number' ? obj.num_turns : null,
    };
  }

  return null;
}

const INTERNAL_AUTOMATED_TITLE_RE = /^(?:你正在作为目标训练监工\s*AI|你是一个(?:纯文本)?只读训练状态|Summarize this dummy training|Reply with hello=world|reply with ONLY:)/i;

/**
 * Parse stdout from `agy conversations list --sort age --limit 0` into newest-first conversation entries:
 * `[{ conversationId, title, updatedAt }]`.
 * Filters out internal headless Shadow Fork helper conversations so the user sees meaningful chats.
 * Exported as a pure function for unit testing.
 */
export function parseConversationsListOutput(stdout, limit = 20) {
  const maxItems = Math.max(1, Number(limit) || 20);
  const rows = [];
  const lineRe = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\s+\S+\s+\S+\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s*(.*)$/;

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(lineRe);
    if (!m) continue;
    const conversationId = m[1];
    const modified = m[2]; // e.g. "2026-12-16 18:59"
    const rawTitle = (m[4] || '').trim();
    if (rawTitle && INTERNAL_AUTOMATED_TITLE_RE.test(rawTitle)) continue;
    const isUntitled = !rawTitle || rawTitle === '(untitled)';
    const title = isUntitled ? '(未命名对话)' : rawTitle;
    rows.push({
      conversationId,
      title,
      updatedAt: modified.replace(' ', 'T'),
      _isUntitled: isUntitled,
      _sortKey: modified,
    });
  }

  // Sort newest modified first; prefer titled conversations when same minute or prioritize titled chats
  rows.sort((a, b) => {
    if (a._isUntitled !== b._isUntitled) return a._isUntitled ? 1 : -1;
    return b._sortKey.localeCompare(a._sortKey);
  });

  return rows.slice(0, maxItems).map(({ conversationId, title, updatedAt }) => ({
    conversationId,
    title,
    updatedAt,
  }));
}

/**
 * Create a single-flight Webpage Manager AI (`agy`) runner bound to `workspaceDir`.
 *
 * @param {object} [opts]
 * @param {string} [opts.workspaceDir]
 * @param {string|null} [opts.defaultModel=null]
 * @param {Function} [opts._spawn] - Optional spawn override for testing
 * @param {Function} [opts._execFile] - Optional execFile override for testing
 */
export function createSiteAssistant({
  workspaceDir = DEFAULT_WORKSPACE_DIR,
  defaultModel = null,
  _spawn = spawn,
  _execFile = execFile,
} = {}) {
  const resolvedWorkspace = path.resolve(String(workspaceDir || DEFAULT_WORKSPACE_DIR));

  let activeRun = null; // { child, cancelRequested, cancelPromise, resolveCancel }

  function isRunning() {
    return activeRun !== null;
  }

  function cancel() {
    if (!activeRun) {
      return Promise.resolve(false);
    }
    const run = activeRun;
    if (run.cancelPromise) {
      return run.cancelPromise;
    }

    run.cancelRequested = true;
    run.cancelPromise = new Promise((resolve) => {
      run.resolveCancel = resolve;
      try {
        run.child.kill('SIGTERM');
      } catch {
        // ignore
      }
      const killTimer = setTimeout(() => {
        if (activeRun === run) {
          try {
            run.child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 2000);
      killTimer.unref?.();
      run.killTimer = killTimer;
    });
    return run.cancelPromise;
  }

  async function sendMessage({
    prompt,
    conversationId = null,
    model = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    onEvent,
  } = {}) {
    if (activeRun) {
      const busyErr = new Error('网页管理 AI 正在执行上一条指令，请稍候或先点击停止');
      busyErr.code = 'BUSY';
      busyErr.statusCode = 409;
      throw busyErr;
    }

    const cleanPrompt = String(prompt ?? '').trim();
    if (!cleanPrompt) {
      const badErr = new Error('prompt is required');
      badErr.code = 'EINVAL';
      badErr.statusCode = 400;
      throw badErr;
    }

    const resumeId = conversationId && String(conversationId).trim() ? String(conversationId).trim() : null;
    const effectiveModel = (model && String(model).trim()) || (defaultModel && String(defaultModel).trim()) || null;
    const effectiveTimeout = Math.max(10_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    const printTimeoutSec = Math.max(10, Math.floor(effectiveTimeout / 1000) - 5);

    const finalPrompt = resumeId
      ? cleanPrompt
      : buildNewConversationPrompt(cleanPrompt, resolvedWorkspace);

    const args = [
      '--output-format', 'stream-json',
      '--mode', 'auto',
      '--print-timeout', `${printTimeoutSec}s`,
    ];
    if (resumeId) {
      args.push('--conversation', resumeId);
    }
    if (effectiveModel) {
      args.push('--model', effectiveModel);
    }
    args.push('-p', finalPrompt);

    const emit = (ev) => {
      try {
        onEvent?.(ev);
      } catch {
        // Never break stream parsing on callback error
      }
    };

    const beforeSnap = snapshotWorkspaceFiles(resolvedWorkspace);
    const startMs = Date.now();

    return new Promise((resolve) => {
      let child;
      try {
        child = _spawn('agy', args, {
          cwd: resolvedWorkspace,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: process.env,
        });
      } catch (err) {
        resolve({
          ok: false,
          cancelled: false,
          conversationId: resumeId,
          reply: '',
          error: `无法启动 agy CLI: ${err?.message || String(err)}`,
          durationMs: Math.max(0, Date.now() - startMs),
          toolSteps: [],
          touchedFrontend: false,
          touchedBackend: false,
        });
        return;
      }

      const run = {
        child,
        cancelRequested: false,
        cancelPromise: null,
        resolveCancel: null,
        killTimer: null,
      };
      activeRun = run;

      let resolvedConvId = resumeId;
      let streamedReply = '';
      let finalResult = null;
      let stdoutBuf = '';
      const stderrChunks = [];
      const toolSteps = [];
      const seenStepTools = new Set();
      const toolTouchedPaths = new Set();
      let settled = false;
      let timedOut = false;

      emit({
        type: 'status',
        conversationId: resolvedConvId,
        statusText: resumeId ? '正在续接 agy 会话...' : '正在启动新的 agy 会话...',
      });

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        const kt = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 2000);
        kt.unref?.();
      }, effectiveTimeout);
      timeoutTimer.unref?.();

      const processLine = (rawLine) => {
        const parsed = parseStreamJsonLine(rawLine);
        if (!parsed) return;

        if (parsed.conversationId && !resolvedConvId) {
          resolvedConvId = parsed.conversationId;
        } else if (parsed.conversationId) {
          resolvedConvId = parsed.conversationId;
        }

        if (parsed.kind === 'init') {
          emit({
            type: 'meta',
            conversationId: resolvedConvId,
            statusText: `已连接 agy${parsed.model ? ` (${parsed.model})` : ''}，正在理解需求...`,
          });
          return;
        }

        if (parsed.kind === 'step_update') {
          if (parsed.toolPaths && parsed.toolPaths.length > 0) {
            for (const p of parsed.toolPaths) toolTouchedPaths.add(p);
          }

          if (parsed.toolName) {
            const key = `${parsed.stepIndex ?? 'x'}:${parsed.toolName}`;
            if (!seenStepTools.has(key)) {
              seenStepTools.add(key);
              toolSteps.push({
                stepIndex: parsed.stepIndex,
                toolName: parsed.toolName,
                state: parsed.state || 'ACTIVE',
              });
              emit({
                type: 'tool',
                conversationId: resolvedConvId,
                toolName: parsed.toolName,
                statusText: `正在调用工具: ${parsed.toolName}...`,
              });
            }
          } else if (parsed.stepType === 'thinking' && parsed.state === 'ACTIVE') {
            emit({
              type: 'status',
              conversationId: resolvedConvId,
              statusText: 'AI 正在思考方案...',
            });
          } else if (parsed.stepType === 'agent_response' && parsed.state === 'ACTIVE' && !parsed.textDelta && !streamedReply) {
            emit({
              type: 'status',
              conversationId: resolvedConvId,
              statusText: 'AI 正在生成回复...',
            });
          }

          if (parsed.textDelta) {
            streamedReply += parsed.textDelta;
            emit({
              type: 'delta',
              conversationId: resolvedConvId,
              text: parsed.textDelta,
            });
          }
          return;
        }

        if (parsed.kind === 'result') {
          finalResult = parsed;
        }
      };

      const finish = (code, spawnErr = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (run.killTimer) clearTimeout(run.killTimer);
        if (activeRun === run) activeRun = null;
        if (run.resolveCancel) run.resolveCancel(true);

        // Flush any remaining buffered stdout line
        if (stdoutBuf.trim()) {
          processLine(stdoutBuf);
          stdoutBuf = '';
        }

        const afterSnap = snapshotWorkspaceFiles(resolvedWorkspace);
        const diff = diffWorkspaceSnapshots(beforeSnap, afterSnap);

        let touchedFrontend = diff.touchedFrontend;
        let touchedBackend = diff.touchedBackend;
        // Also respect explicit write/edit tool path hints if file size+mtime happened to match
        const hasWriteTool = toolSteps.some((t) =>
          /(?:write|edit|replace|sed|multi_replace)/i.test(t.toolName),
        );
        if (hasWriteTool) {
          for (const p of toolTouchedPaths) {
            if (p.startsWith('public/')) touchedFrontend = true;
            if (p.startsWith('src/') || p === 'package.json') touchedBackend = true;
          }
        }

        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
        const durationMs = Math.max(0, Date.now() - startMs);
        const reply = (finalResult?.response || streamedReply || '').trim();

        if (run.cancelRequested) {
          resolve({
            ok: false,
            cancelled: true,
            conversationId: resolvedConvId,
            reply,
            error: '已手动停止本次请求',
            durationMs,
            toolSteps,
            touchedFrontend,
            touchedBackend,
          });
          return;
        }

        if (spawnErr) {
          resolve({
            ok: false,
            cancelled: false,
            conversationId: resolvedConvId,
            reply,
            error: `agy 启动失败: ${spawnErr.message}`,
            durationMs,
            toolSteps,
            touchedFrontend,
            touchedBackend,
          });
          return;
        }

        if (timedOut) {
          resolve({
            ok: false,
            cancelled: false,
            conversationId: resolvedConvId,
            reply,
            error: `agy 响应超时 (${Math.round(effectiveTimeout / 1000)}s)`,
            durationMs,
            toolSteps,
            touchedFrontend,
            touchedBackend,
          });
          return;
        }

        const resultIsError = finalResult && (finalResult.status === 'ERROR' || Boolean(finalResult.error));
        const ok = code === 0 && !resultIsError;
        let errorMsg = null;
        if (!ok) {
          errorMsg = finalResult?.error
            || stderrText.split('\n').filter((l) => !/^warning:/i.test(l.trim())).join('\n').trim().slice(0, 400)
            || `agy 退出码 ${code}`;
        }

        resolve({
          ok,
          cancelled: false,
          conversationId: resolvedConvId,
          reply,
          error: errorMsg,
          durationMs,
          toolSteps,
          touchedFrontend,
          touchedBackend,
        });
      };

      child.stdout?.on('data', (chunk) => {
        const str = chunk.toString('utf8');
        if (stdoutBuf.length + str.length > MAX_LINE_BUFFER_BYTES) {
          stdoutBuf = '';
        }
        stdoutBuf += str;
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          processLine(line);
        }
      });

      child.stderr?.on('data', (chunk) => {
        if (stderrChunks.length < 64) {
          stderrChunks.push(chunk);
        }
      });

      child.on('error', (err) => finish(1, err));
      child.on('close', (code) => finish(typeof code === 'number' ? code : 1, null));
    });
  }

  function listLocalConversations(limit = 20) {
    return new Promise((resolve) => {
      try {
        _execFile(
          'agy',
          ['conversations', 'list', '--sort', 'age', '--limit', '0'],
          { timeout: 8000, maxBuffer: 4 * 1024 * 1024, env: process.env },
          (err, stdout) => {
            if (err && !stdout) {
              resolve([]);
              return;
            }
            resolve(parseConversationsListOutput(stdout, limit));
          },
        );
      } catch {
        resolve([]);
      }
    });
  }

  return {
    isRunning,
    cancel,
    sendMessage,
    listLocalConversations,
  };
}
