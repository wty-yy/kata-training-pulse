// Fast SSH telemetry collector for Linux GPU training servers (nvidia-smi + tmux + AI agent inspection).
// Uses OpenSSH ControlMaster multiplexing and stdin bash scripts to avoid shell-escaping bugs.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makePaneKey } from './schema.js';

const DEFAULT_CONTROL_DIR = path.join(os.tmpdir(), 'trainmon_ssh_ctl');
const MAX_CONTROL_PATH_BYTES = 86; // Leave >=21 bytes under Linux UNIX_PATH_MAX (108) for OpenSSH's 17-byte bind suffix
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024; // 16 MiB safety cap

const BRAILLE_SPINNER_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;
const HORIZONTAL_RULE_RE = /^\s*[─━═\-]{12,}\s*$/;

/**
 * Strip ANSI escape sequences and BOM characters.
 */
export function stripAnsi(text) {
  return String(text ?? '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\uFEFF/g, '');
}

/**
 * Ensure SSH ControlPath directory exists with strict 0o700 permissions.
 */
export function ensureSshControlDir(dir = DEFAULT_CONTROL_DIR) {
  const targetDir = path.resolve(String(dir || DEFAULT_CONTROL_DIR));
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(targetDir, 0o700);
  } catch {
    // Best-effort chmod in case of read-only parent or special fs
  }
  return targetDir;
}

/**
 * Validate SSH host alias to prevent option injection or control characters.
 */
function validateSshHost(host) {
  const h = String(host ?? '').trim();
  if (!h) {
    throw new Error('SSH host is required');
  }
  if (/^-/.test(h) || /[\s\r\n\0]/.test(h)) {
    throw new Error(`Invalid SSH host: ${JSON.stringify(h)}`);
  }
  return h;
}

/**
 * Build a short ControlPath safe under Linux UNIX_PATH_MAX (108 bytes, incl. OpenSSH's 17-char bind temp suffix).
 */
export function buildSshControlPath(controlDir, host) {
  const cleanHost = validateSshHost(host);
  const sockName = `c_${crypto.createHash('sha256').update(cleanHost).digest('hex').slice(0, 10)}`;
  let ctlDir = ensureSshControlDir(controlDir || DEFAULT_CONTROL_DIR);
  let controlPath = path.join(ctlDir, sockName);

  if (Buffer.byteLength(controlPath, 'utf8') > MAX_CONTROL_PATH_BYTES) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
    ctlDir = ensureSshControlDir(path.join(os.tmpdir(), `tm_ssh_${uid}`));
    controlPath = path.join(ctlDir, sockName);
  }
  return controlPath;
}

/**
 * Execute a remote bash script over SSH via stdin (`bash -s`) with ControlMaster multiplexing.
 * Passing the script on stdin makes execution immune to remote shell quoting bugs.
 *
 * @param {string} host
 * @param {string} remoteCmd
 * @param {object} [opts]
 * @param {string} [opts.controlDir]
 * @param {number} [opts.timeoutMs=15000]
 * @param {boolean} [opts.allowNonZero=false]
 * @returns {Promise<{ ok: boolean, code: number, stdout: string, stderr: string, durationMs: number }>}
 */
export function sshExec(host, remoteCmd, { controlDir, timeoutMs = 15000, allowNonZero = false } = {}) {
  const cleanHost = validateSshHost(host);
  const effectiveTimeout = Math.max(1000, Number(timeoutMs) || 15000);
  const controlPath = buildSshControlPath(controlDir, cleanHost);

  const sshArgs = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ControlMaster=auto',
    '-o', 'ControlPersist=120',
    '-o', `ControlPath=${controlPath}`,
    cleanHost,
    'bash -s',
  ];

  const started = Date.now();

  return new Promise((resolve, reject) => {
    const child = spawn('ssh', sshArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let killTimer = null;

    const cleanupTimers = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
    };

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (err) reject(err);
      else resolve(result);
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1500);
      killTimer.unref?.();
    }, effectiveTimeout);
    timeoutTimer.unref?.();

    child.stdout.on('data', (chunk) => {
      if (stdoutBytes < MAX_OUTPUT_BYTES) {
        const remaining = MAX_OUTPUT_BYTES - stdoutBytes;
        stdoutChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderrBytes < MAX_OUTPUT_BYTES) {
        const remaining = MAX_OUTPUT_BYTES - stderrBytes;
        stderrChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on('error', (err) => {
      const durationMs = Date.now() - started;
      const wrapped = new Error(`SSH spawn failed for ${cleanHost}: ${err.message}`);
      wrapped.code = err.code || 'ESPAWN';
      wrapped.stdout = Buffer.concat(stdoutChunks).toString('utf8');
      wrapped.stderr = Buffer.concat(stderrChunks).toString('utf8');
      wrapped.durationMs = durationMs;
      finish(wrapped);
    });

    child.on('close', (code, signal) => {
      const durationMs = Date.now() - started;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const exitCode = typeof code === 'number' ? code : (signal ? 128 : 1);

      if (timedOut) {
        const err = new Error(`SSH command timed out after ${effectiveTimeout}ms on ${cleanHost}`);
        err.code = 'ETIMEDOUT';
        err.timedOut = true;
        err.exitCode = exitCode;
        err.stdout = stdout;
        err.stderr = stderr;
        err.durationMs = durationMs;
        finish(err);
        return;
      }

      if (exitCode !== 0 && !allowNonZero) {
        const detail = stderr.trim() || stdout.trim() || `exit code ${exitCode}`;
        const err = new Error(`SSH command failed on ${cleanHost} (code ${exitCode}): ${detail.slice(0, 400)}`);
        err.code = exitCode;
        err.exitCode = exitCode;
        err.stdout = stdout;
        err.stderr = stderr;
        err.durationMs = durationMs;
        finish(err);
        return;
      }

      finish(null, {
        ok: exitCode === 0,
        code: exitCode,
        stdout,
        stderr,
        durationMs,
      });
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE if remote closes stdin early
    });

    const script = String(remoteCmd ?? '');
    child.stdin.end(script.endsWith('\n') ? script : `${script}\n`);
  });
}

const NON_AI_SHELL_COMMANDS = new Set([
  'zsh', 'bash', 'sh', 'fish', 'tcsh', 'csh', 'dash', 'ksh',
  'docker', 'podman', 'ssh', 'mosh-client', 'tmux', 'screen',
  'vim', 'nvim', 'vi', 'nano', 'less', 'more', 'man',
  'top', 'htop', 'btop', 'nvitop', 'nvtop', 'watch', 'tail', 'cat',
]);

/**
 * Classify a tmux pane's AI agent type from current command, title, descendant cmdlines, and preview text.
 *
 * @param {object} info
 * @param {string} [info.currentCommand]
 * @param {string} [info.title]
 * @param {string[]} [info.childCommands]
 * @param {string[]} [info.previewLines]
 * @returns {{ isAi: boolean, agentType: 'agy'|'codex'|'opencode'|'claude'|'gemini'|'shell' }}
 */
export function classifyPaneAgent({ currentCommand = '', title = '', childCommands = [], previewLines = [] } = {}) {
  const cmd = String(currentCommand || '').trim().toLowerCase();
  const ttl = String(title || '').trim();
  const ttlLower = ttl.toLowerCase();
  const children = Array.isArray(childCommands) ? childCommands.map((c) => String(c || '').trim().toLowerCase()) : [];
  const childExecs = children.map((c) => {
    const first = c.split(/\s+/)[0] || '';
    const idx = first.lastIndexOf('/');
    return idx >= 0 ? first.slice(idx + 1) : first;
  });
  const childBlob = children.join('\n');
  const previewBlob = Array.isArray(previewLines)
    ? previewLines.join('\n').toLowerCase()
    : String(previewLines || '').toLowerCase();

  // Only consult previewBlob for ambiguous launchers (node, empty) — never for plain shells
  // whose scrollback history might merely mention words like "opencode" or "claude".
  const allowPreviewHeuristic = !NON_AI_SHELL_COMMANDS.has(cmd) && !/^python3?(\.\d+)?$/.test(cmd);

  // 1. agy (Antigravity CLI, including wrapper profiles like agy2)
  if (
    cmd === 'agy' ||
    /^agy\d+$/.test(cmd) ||
    /^agy\d*(\s|$)/.test(ttlLower) ||
    childExecs.some((ex) => ex === 'agy' || /^agy\d+$/.test(ex))
  ) {
    return { isAi: true, agentType: 'agy' };
  }

  // 2. codex (OpenAI Codex CLI)
  if (
    cmd === 'codex' ||
    childExecs.includes('codex') ||
    childBlob.includes('@openai/codex') ||
    (allowPreviewHeuristic && previewBlob.includes('ask codex to do anything'))
  ) {
    return { isAi: true, agentType: 'codex' };
  }

  // 3. opencode
  if (
    cmd === 'opencode' ||
    ttl.startsWith('OC |') ||
    childExecs.includes('opencode') ||
    (allowPreviewHeuristic && previewBlob.includes('opencode'))
  ) {
    return { isAi: true, agentType: 'opencode' };
  }

  // 4. claude (Claude Code)
  if (
    cmd === 'claude' ||
    childExecs.includes('claude') ||
    childBlob.includes('@anthropic-ai/claude-code') ||
    (allowPreviewHeuristic && previewBlob.includes('claude code'))
  ) {
    return { isAi: true, agentType: 'claude' };
  }

  // 5. gemini (Gemini CLI / node-based AI CLI TUIs such as gemini-cli or dsh-tui)
  if (
    cmd === 'gemini' ||
    cmd === 'dsh-tui' ||
    childExecs.includes('gemini') ||
    childExecs.includes('dsh-tui') ||
    childBlob.includes('@google/gemini-cli') ||
    (cmd === 'node' && (
      childBlob.includes('gemini') ||
      childBlob.includes('dsh-tui') ||
      ttl.startsWith('✦') ||
      previewBlob.includes('gemini') ||
      previewBlob.includes('type your message') ||
      previewBlob.includes('deepseek-')
    ))
  ) {
    return { isAi: true, agentType: 'gemini' };
  }

  return { isAi: false, agentType: 'shell' };
}

/**
 * Split an `agy` captured pane screen into logical regions:
 *   contentLines (conversation above prompt box),
 *   inputBoxLines (inside the `>` prompt box),
 *   belowInputLines (Swarm / timer / cron / background worker badges),
 *   statusLines (bottom bar with vim mode, shortcuts, model info).
 */
export function splitAgyScreenRegions(rawCapture) {
  const cleaned = stripAnsi(rawCapture).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = cleaned.split('\n');

  // Trim trailing completely empty lines
  let end = rawLines.length - 1;
  while (end >= 0 && !rawLines[end].trim()) end -= 1;
  const lines = rawLines.slice(0, end + 1);

  const ruleIndices = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (HORIZONTAL_RULE_RE.test(lines[i])) {
      ruleIndices.push(i);
    }
  }

  if (ruleIndices.length < 2) {
    const statusLines = lines.length > 0 ? [lines[lines.length - 1]] : [];
    const contentLines = lines.length > 1 ? lines.slice(0, -1) : [];
    return {
      hasPromptBox: false,
      contentLines,
      inputBoxLines: [],
      belowInputLines: [],
      statusLines,
    };
  }

  const lastRuleIdx = ruleIndices[ruleIndices.length - 1];
  const statusLines = lines.slice(lastRuleIdx + 1).filter((l) => l.trim());

  // Locate the bottom-most consecutive pair of rules enclosing a '>' prompt line
  let ruleTop = -1;
  let ruleBot = -1;
  for (let r = ruleIndices.length - 1; r >= 1; r -= 1) {
    const top = ruleIndices[r - 1];
    const bot = ruleIndices[r];
    if (bot - top <= 1 || bot - top > 18) continue;
    const between = lines.slice(top + 1, bot);
    if (between.some((l) => /^\s*>/.test(l))) {
      ruleTop = top;
      ruleBot = bot;
      break;
    }
  }

  if (ruleTop === -1) {
    // Fallback: no '>' box found (e.g. pane is scrolled or busy without prompt box)
    return {
      hasPromptBox: false,
      contentLines: lines.slice(0, lastRuleIdx),
      inputBoxLines: [],
      belowInputLines: [],
      statusLines,
    };
  }

  const contentLines = lines.slice(0, ruleTop);
  const inputBoxLines = lines.slice(ruleTop + 1, ruleBot);
  const belowInputLines = ruleBot < lastRuleIdx
    ? lines.slice(ruleBot + 1, lastRuleIdx)
    : [];

  return {
    hasPromptBox: true,
    contentLines,
    inputBoxLines,
    belowInputLines,
    statusLines,
  };
}

/**
 * Clean a single `agy` status/badge line (Swarm, timer, cron, background subagent) into a crisp UI badge.
 */
function formatBadgeLine(line) {
  let s = String(line || '').trim();
  if (!s) return null;
  if (/^[↓↑]\s*\d+\s+more$/i.test(s)) return null;
  // Remove leading bullet glyph
  s = s.replace(/^[●•◉○◆]\s*/, '').trim();
  if (!s) return null;
  // Trim repetitive UI shortcut suffixes
  s = s.replace(/\s*·\s*alt\+s\s+board(?:\s*·\s*alt\+x\s+dismiss)?/gi, '');
  s = s.replace(/\s*·\s*alt\+x\s+dismiss/gi, '');
  s = s.replace(/\s{2,}/g, ' · ').trim();
  if (!s) return null;
  return s.length > 140 ? `${s.slice(0, 137)}...` : s;
}

/**
 * Analyze captured terminal text for vimMode, agentBusy, badges, and clean previewLines.
 *
 * @param {string} rawCapture
 * @param {object} [opts]
 * @param {string} [opts.agentType='shell']
 * @param {string|null} [opts.editorMode=null] - e.g. 'vim' from agy settings.json
 * @param {number} [opts.maxPreviewLines=15]
 * @returns {{ vimMode: 'insert'|'normal'|'unknown', agentBusy: boolean, badges: string[], previewLines: string[] }}
 */
export function analyzePaneOutput(rawCapture, { agentType = 'shell', editorMode = null, maxPreviewLines = 15 } = {}) {
  const cleaned = stripAnsi(rawCapture).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const allNonEmpty = cleaned
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);

  if (agentType === 'agy') {
    const regions = splitAgyScreenRegions(cleaned);
    const statusText = regions.statusLines.join(' ');

    // 1. Vim mode detection
    let vimMode = 'unknown';
    if (/--\s*INSERT\s*--/i.test(statusText)) {
      vimMode = 'insert';
    } else if (/--\s*(?:NORMAL|VISUAL|REPLACE)\s*--/i.test(statusText)) {
      vimMode = 'normal';
    } else if (String(editorMode || '').toLowerCase() === 'vim' && /\?\s*for shortcuts/i.test(statusText)) {
      // agy in vim mode hides '-- INSERT --' when in NORMAL mode, showing bare '? for shortcuts'
      vimMode = 'normal';
    }

    // 2. Badges strictly from below-input region (Swarm, cron, timer, background workers)
    const badges = [];
    for (const rawLine of regions.belowInputLines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (
        /^[●•◉○]/.test(trimmed) ||
        /\b(?:Swarm|cron|timer|Agent|subagent)\b/i.test(trimmed)
      ) {
        const badge = formatBadgeLine(trimmed);
        if (badge && !badges.includes(badge)) {
          badges.push(badge);
        }
      }
    }

    // 3. Main-turn agentBusy detection (NEVER triggered by background Swarm worker lines below the '>' prompt box!)
    let agentBusy = false;
    const isSlashPopup = regions.belowInputLines.some((l) => /↑\/↓\s+Navigate/i.test(l)) ||
      regions.statusLines.some((l) => /↑\/↓\s+Navigate/i.test(l));

    if (!isSlashPopup && /\besc\s+to\s+(?:interrupt|cancel)\b/i.test(statusText)) {
      agentBusy = true;
    }

    const contentNonEmpty = regions.contentLines
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0 && !HORIZONTAL_RULE_RE.test(l));

    const recentContent = contentNonEmpty.slice(-4);
    const lastContentLine = recentContent[recentContent.length - 1] || '';

    if (!agentBusy) {
      // Active Braille spinner above the prompt box (e.g., "⠋ Thinking...", "⠙ Generating...", "⠹ Running...")
      if (recentContent.some((l) => BRAILLE_SPINNER_RE.test(l))) {
        agentBusy = true;
      } else if (!regions.hasPromptBox) {
        // No idle '>' input box present: check if actively thinking/working
        if (
          /\b(?:Thought\s+for|Thinking|Generating|Working|Running)\b/i.test(recentContent.join('\n')) ||
          /\besc\s+to\s+(?:interrupt|cancel)\b/i.test(cleaned)
        ) {
          agentBusy = true;
        }
      } else {
        // Prompt box IS visible: only busy if the final line immediately above the box is an active
        // in-progress status (e.g., "Thinking..." / "Generating..." / "Running..." without past-tense icon),
        // NOT a completed "○ Thought for 58.4s" or "● Used 13 tools" line.
        if (
          /^\s*(?:Thinking|Generating|Working|Streaming|Calling\s+tool)\b(?:\.{3}|…)?/i.test(lastContentLine) ||
          /^\s*●\s+Running\b/i.test(lastContentLine)
        ) {
          agentBusy = true;
        }
      }
    }

    // 4. Clean previewLines from conversation content above the prompt box
    const previewLines = (contentNonEmpty.length > 0 ? contentNonEmpty : allNonEmpty)
      .filter((l) => !HORIZONTAL_RULE_RE.test(l))
      .slice(-maxPreviewLines);

    return { vimMode, agentBusy, badges, previewLines };
  }

  // Non-agy AI agents (codex, opencode, claude, gemini) and plain shells
  let agentBusy = false;
  const badges = [];
  const tailLines = allNonEmpty.slice(-10);
  const tailBlob = tailLines.join('\n');

  if (agentType === 'codex') {
    const hasIdlePrompt = tailLines.some((l) => /^\s*›/.test(l));
    if (
      /\besc\s+to\s+interrupt\b/i.test(tailBlob) ||
      tailLines.slice(0, -2).some((l) => BRAILLE_SPINNER_RE.test(l)) ||
      (!hasIdlePrompt && /\b(?:Working|Thinking|Running)\b/i.test(tailLines.slice(-3).join('\n')))
    ) {
      agentBusy = true;
    }
  } else if (agentType === 'opencode' || agentType === 'claude' || agentType === 'gemini') {
    if (
      /\besc\s+to\s+(?:interrupt|cancel)\b/i.test(tailBlob) ||
      tailLines.some((l) => BRAILLE_SPINNER_RE.test(l)) ||
      /\b(?:Thinking\.{3}|Generating\.{3}|Working\.{3})\b/i.test(tailLines.slice(-4).join('\n'))
    ) {
      agentBusy = true;
    }
  }

  const previewLines = allNonEmpty
    .filter((l) => !HORIZONTAL_RULE_RE.test(l))
    .slice(-maxPreviewLines);

  return {
    vimMode: 'unknown',
    agentBusy,
    badges,
    previewLines,
  };
}

const MAX_GPU_PROC_CMD_CHARS = 2000;

function normalizeGpuProcType(val) {
  const s = String(val ?? '').trim().toUpperCase();
  if (s === 'C+G' || s === 'G+C' || s === 'CG') return 'C+G';
  if (s === 'G') return 'G';
  return 'C';
}

function parsePsMap(psLines) {
  const psMap = new Map();
  for (const rawLine of String(psLines || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    psMap.set(pid, {
      pid,
      user: m[2],
      etime: m[3],
      cmd: m[4].trim().slice(0, MAX_GPU_PROC_CMD_CHARS),
    });
  }
  return psMap;
}

function extractLeadingNum(val) {
  const s = String(val ?? '').trim();
  if (!s || /^\[?n\/a\]?$/i.test(s) || /^\[?not supported\]?$/i.test(s)) return null;
  const m = s.match(/[-+]?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

function finalizeGpuProcesses(rawProcs, psMap) {
  const byPid = new Map();
  for (const raw of rawProcs || []) {
    const pid = Number(raw?.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const type = normalizeGpuProcType(raw?.type);
    const memMiB = Math.max(0, Math.round(extractLeadingNum(raw?.memMiB) ?? 0));
    const psInfo = psMap.get(pid);
    const fallbackName = String(raw?.processName || raw?.cmd || '').trim().slice(0, MAX_GPU_PROC_CMD_CHARS);
    const cmd = psInfo?.cmd || fallbackName;
    const user = psInfo?.user || String(raw?.user || 'unknown');
    const etime = psInfo?.etime || String(raw?.etime || '');

    const prev = byPid.get(pid);
    if (prev) {
      if (prev.type !== type) prev.type = 'C+G';
      prev.memMiB = Math.max(prev.memMiB, memMiB);
      if (!prev.cmd && cmd) prev.cmd = cmd;
    } else {
      byPid.set(pid, { pid, type, user, memMiB, etime, cmd });
    }
  }
  return Array.from(byPid.values()).sort((a, b) => (b.memMiB - a.memMiB) || (a.pid - b.pid));
}

/**
 * Parse raw `nvidia-smi -q -x` XML output and `ps` lines into normalized GPU telemetry objects,
 * capturing ALL GPU processes (`C`, `G`, and `C+G`) with up to 2000-char full commands.
 * Exported as a pure function for unit testing.
 */
export function parseNvidiaSmiXml(xmlText, psLines = '') {
  const xml = String(xmlText || '');
  if (!xml.includes('<gpu')) return [];
  const psMap = parsePsMap(psLines);

  const tagVal = (block, tag) => {
    const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i'));
    return m ? m[1].trim() : '';
  };
  const nestedVal = (block, parent, child) => {
    const p = tagVal(block, parent);
    return p ? tagVal(p, child) : '';
  };

  const gpus = [];
  const gpuRe = /<gpu\b[^>]*>([\s\S]*?)<\/gpu>/gi;
  let gm;
  let idx = 0;
  while ((gm = gpuRe.exec(xml)) !== null) {
    const block = gm[1];
    const name = tagVal(block, 'product_name') || `GPU ${idx}`;
    const utilPct = extractLeadingNum(nestedVal(block, 'utilization', 'gpu_util')) ?? 0;
    const memUsedMiB = Math.round(extractLeadingNum(nestedVal(block, 'fb_memory_usage', 'used')) ?? 0);
    const memTotalMiB = Math.round(extractLeadingNum(nestedVal(block, 'fb_memory_usage', 'total')) ?? 0);
    const tempC = extractLeadingNum(nestedVal(block, 'temperature', 'gpu_temp'));
    const pwrBlock = tagVal(block, 'gpu_power_readings') || tagVal(block, 'power_readings');
    const powerW = extractLeadingNum(
      tagVal(pwrBlock, 'power_draw') || tagVal(pwrBlock, 'average_power_draw'),
    );
    const powerLimitW = extractLeadingNum(
      tagVal(pwrBlock, 'current_power_limit')
      || tagVal(pwrBlock, 'power_limit')
      || tagVal(pwrBlock, 'enforced_power_limit'),
    );

    const rawProcs = [];
    const procsBlock = tagVal(block, 'processes');
    const piRe = /<process_info>([\s\S]*?)<\/process_info>/gi;
    let pm;
    while ((pm = piRe.exec(procsBlock)) !== null) {
      const pb = pm[1];
      rawProcs.push({
        pid: tagVal(pb, 'pid'),
        type: tagVal(pb, 'type') || 'C',
        memMiB: tagVal(pb, 'used_memory'),
        processName: tagVal(pb, 'process_name'),
      });
    }

    gpus.push({
      index: idx,
      name,
      utilPct,
      memUsedMiB,
      memTotalMiB,
      tempC,
      powerW,
      powerLimitW,
      processes: finalizeGpuProcesses(rawProcs, psMap),
    });
    idx += 1;
  }

  return gpus;
}

/**
 * Parse raw CSV outputs from nvidia-smi (plus optional `nvidia-smi pmon -c 1` lines for G/C+G fallback)
 * and `ps` into normalized GPU telemetry objects.
 * Exported as a pure function for unit testing.
 */
export function parseNvidiaSmiOutput(gpuCsv, appsCsv = '', psLines = '', pmonLines = '') {
  const psMap = parsePsMap(psLines);
  const gpus = [];
  const uuidToGpu = new Map();
  const idxToGpu = new Map();

  for (const rawLine of String(gpuCsv || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(',').map((s) => s.trim());
    if (parts.length < 9) continue;
    const [idxStr, uuid, name, utilStr, memUsedStr, memTotalStr, tempStr, powerStr, powerLimitStr] = parts;
    const index = Number(idxStr);
    if (!Number.isInteger(index)) continue;

    const gpu = {
      index,
      name: name || `GPU ${index}`,
      utilPct: extractLeadingNum(utilStr) ?? 0,
      memUsedMiB: Math.round(extractLeadingNum(memUsedStr) ?? 0),
      memTotalMiB: Math.round(extractLeadingNum(memTotalStr) ?? 0),
      tempC: extractLeadingNum(tempStr),
      powerW: extractLeadingNum(powerStr),
      powerLimitW: extractLeadingNum(powerLimitStr),
      _rawProcs: [],
    };
    gpus.push(gpu);
    if (uuid) uuidToGpu.set(uuid, gpu);
    idxToGpu.set(index, gpu);
  }

  for (const rawLine of String(appsCsv || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(',').map((s) => s.trim());
    if (parts.length < 3) continue;
    const [uuid, pidStr, memStr, procName] = parts;
    const gpu = uuidToGpu.get(uuid);
    const pid = Number(pidStr);
    if (!gpu || !Number.isInteger(pid)) continue;
    gpu._rawProcs.push({
      pid,
      type: 'C',
      memMiB: memStr,
      processName: procName || '',
    });
  }

  // Merge optional `nvidia-smi pmon -c 1 -s um` lines so G / C+G processes are captured on CSV fallback
  for (const rawLine of String(pmonLines || '').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 4) continue;
    const gpuIdx = Number(cols[0]);
    const pid = Number(cols[1]);
    const type = cols[2];
    if (!Number.isInteger(gpuIdx) || !Number.isInteger(pid) || pid <= 0) continue;
    const gpu = idxToGpu.get(gpuIdx);
    if (!gpu) continue;
    // In `pmon -c 1 -s um`, cols are: gpu pid type sm mem enc dec jpg ofa fb ccpm command (or fewer columns depending on driver)
    const cmdName = cols[cols.length - 1] || '';
    const fbCand = cols.length >= 10 ? cols[cols.length - 3] : (cols.length >= 5 ? cols[4] : '0');
    gpu._rawProcs.push({
      pid,
      type,
      memMiB: fbCand,
      processName: cmdName !== '-' ? cmdName : '',
    });
  }

  gpus.sort((a, b) => a.index - b.index);
  return gpus.map(({ _rawProcs, ...gpu }) => ({
    ...gpu,
    processes: finalizeGpuProcesses(_rawProcs, psMap),
  }));
}

/**
 * Parse POSIX `df -P -B1` output into deduplicated disk headroom entries:
 * `[{ mount, availGiB, totalGiB, usedPct }]`.
 * Exported as a pure function for unit testing.
 */
export function parseDfOutput(dfText) {
  const GiB = 1024 ** 3;
  const byMount = new Map();
  const lines = String(dfText || '').split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^Filesystem\b/i.test(line)) continue;
    // POSIX `df -P -B1`: Filesystem 1B-blocks Used Available Capacity Mounted-on
    const m = line.match(/^\S+\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+(?:\.\d+)?)%\s+(.+)$/);
    if (!m) continue;
    const totalBytes = Number(m[1]);
    const availBytes = Number(m[3]);
    const usedPct = Number(m[4]);
    const mount = m[5].trim();
    if (!mount || !Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(availBytes)) {
      continue;
    }
    if (byMount.has(mount)) continue;
    byMount.set(mount, {
      mount,
      availGiB: Math.round((availBytes / GiB) * 10) / 10,
      totalGiB: Math.round((totalBytes / GiB) * 10) / 10,
      usedPct: Math.round(usedPct * 10) / 10,
    });
  }

  return Array.from(byMount.values());
}

/**
 * Normalize raw JSON payload emitted by the batched remote telemetry probe script.
 * Exported as a pure function for unit testing.
 */
export function normalizeTelemetryPayload(host, payload, { collectedAt, latencyMs }) {
  let gpus = [];
  if (Array.isArray(payload?.gpusRaw) && payload.gpusRaw.length > 0) {
    const psMap = parsePsMap(payload?.psLines || '');
    gpus = payload.gpusRaw
      .map((g, idx) => ({
        index: Number.isInteger(Number(g.index)) ? Number(g.index) : idx,
        name: String(g.name || `GPU ${idx}`),
        utilPct: extractLeadingNum(g.utilPct) ?? 0,
        memUsedMiB: Math.round(extractLeadingNum(g.memUsedMiB) ?? 0),
        memTotalMiB: Math.round(extractLeadingNum(g.memTotalMiB) ?? 0),
        tempC: extractLeadingNum(g.tempC),
        powerW: extractLeadingNum(g.powerW),
        powerLimitW: extractLeadingNum(g.powerLimitW),
        processes: finalizeGpuProcesses(g.processes || [], psMap),
      }))
      .sort((a, b) => a.index - b.index);
  } else if (payload?.nvidiaXml) {
    gpus = parseNvidiaSmiXml(payload.nvidiaXml, payload?.psLines || '');
  } else {
    gpus = parseNvidiaSmiOutput(
      payload?.gpuCsv || '',
      payload?.appsCsv || '',
      payload?.psLines || '',
      payload?.pmonLines || '',
    );
  }

  let disks = [];
  if (Array.isArray(payload?.disks)) {
    const seenMounts = new Set();
    for (const d of payload.disks) {
      if (!d || typeof d !== 'object') continue;
      const mount = String(d.mount || '').trim();
      if (!mount || seenMounts.has(mount)) continue;
      const availGiB = Number(d.availGiB);
      const totalGiB = Number(d.totalGiB);
      const usedPct = Number(d.usedPct);
      if (!Number.isFinite(availGiB) || !Number.isFinite(totalGiB) || !Number.isFinite(usedPct)) continue;
      seenMounts.add(mount);
      disks.push({
        mount,
        availGiB: Math.round(availGiB * 10) / 10,
        totalGiB: Math.round(totalGiB * 10) / 10,
        usedPct: Math.round(usedPct * 10) / 10,
      });
    }
  } else if (payload?.dfText) {
    disks = parseDfOutput(payload.dfText);
  }

  const rawPanes = Array.isArray(payload?.panes) ? payload.panes : [];
  const panes = rawPanes.map((p) => {
    const session = String(p.session ?? '');
    const windowIndex = Number.isInteger(Number(p.windowIndex)) ? Number(p.windowIndex) : 0;
    const paneIndex = Number.isInteger(Number(p.paneIndex)) ? Number(p.paneIndex) : 0;
    const target = `${session}:${windowIndex}.${paneIndex}`;
    const paneKey = makePaneKey(host, target);

    const rawCapture = String(p.capture || '');
    const preLines = stripAnsi(rawCapture)
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);

    const { isAi, agentType } = classifyPaneAgent({
      currentCommand: p.currentCommand,
      title: p.title,
      childCommands: p.childCommands || [],
      previewLines: preLines,
    });

    const analysis = analyzePaneOutput(rawCapture, {
      agentType,
      editorMode: p.editorMode || null,
      maxPreviewLines: 15,
    });

    return {
      paneKey,
      target,
      tmuxPaneId: String(p.tmuxPaneId || ''),
      session,
      windowIndex,
      paneIndex,
      panePid: Number.isInteger(Number(p.panePid)) ? Number(p.panePid) : null,
      currentCommand: String(p.currentCommand || ''),
      title: String(p.title || ''),
      cwd: String(p.cwd || ''),
      isAi,
      agentType,
      conversationId: p.conversationId ? String(p.conversationId) : null,
      appDataDir: p.appDataDir ? String(p.appDataDir) : null,
      vimMode: analysis.vimMode,
      agentBusy: analysis.agentBusy,
      badges: analysis.badges,
      previewLines: analysis.previewLines,
    };
  });

  return {
    host,
    reachable: true,
    error: null,
    collectedAt,
    latencyMs,
    disks,
    gpus,
    panes,
  };
}

/**
 * Single batched remote probe script (Python 3 invoked via bash stdin).
 * Collects nvidia-smi GPUs + compute app processes + tmux panes + /proc descendant tree +
 * exact agy presence lock conversationId/appDataDir + settings.json editorMode + tmux capture-pane.
 */
const REMOTE_TELEMETRY_SCRIPT = String.raw`
python3 - <<'PYEOF'
import json, os, re, subprocess
import xml.etree.ElementTree as ET

def run_cmd(args, timeout=8):
    try:
        p = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout, p.stderr
    except Exception as e:
        return -1, "", str(e)

def first_num(s):
    if not s:
        return None
    st = s.strip()
    if not st or st.lower() in ("n/a", "[n/a]", "not supported", "[not supported]"):
        return None
    m = re.search(r"[-+]?\d+(?:\.\d+)?", st)
    return float(m.group(0)) if m else None

# 1. GPUs and ALL processes (C, G, C+G) via single nvidia-smi -q -x XML probe (with CSV + pmon fallback)
gpus_raw = []
gpu_csv = ""
apps_csv = ""
pmon_lines = ""
all_pids = set()

rc_xml, xml_out, _ = run_cmd(["nvidia-smi", "-q", "-x"], timeout=9)
if rc_xml == 0 and "<gpu" in xml_out:
    try:
        root = ET.fromstring(xml_out)
        for idx, g in enumerate(root.findall("gpu")):
            name = (g.findtext("product_name") or f"GPU {idx}").strip()
            util = first_num(g.findtext("utilization/gpu_util"))
            mem_used = first_num(g.findtext("fb_memory_usage/used"))
            mem_total = first_num(g.findtext("fb_memory_usage/total"))
            temp = first_num(g.findtext("temperature/gpu_temp"))
            pwr = first_num(
                g.findtext("gpu_power_readings/power_draw")
                or g.findtext("power_readings/power_draw")
                or g.findtext("gpu_power_readings/average_power_draw")
            )
            plim = first_num(
                g.findtext("gpu_power_readings/current_power_limit")
                or g.findtext("gpu_power_readings/power_limit")
                or g.findtext("power_readings/power_limit")
                or g.findtext("gpu_power_readings/enforced_power_limit")
            )
            procs = []
            for pi in g.findall("processes/process_info"):
                pid_s = (pi.findtext("pid") or "").strip()
                if not pid_s.isdigit():
                    continue
                all_pids.add(pid_s)
                ptype = (pi.findtext("type") or "C").strip()
                pmem = first_num(pi.findtext("used_memory"))
                pname = (pi.findtext("process_name") or "").strip()
                procs.append({
                    "pid": int(pid_s),
                    "type": ptype,
                    "memMiB": int(round(pmem)) if pmem is not None else 0,
                    "processName": pname,
                })
            gpus_raw.append({
                "index": idx,
                "name": name,
                "utilPct": util if util is not None else 0,
                "memUsedMiB": int(round(mem_used)) if mem_used is not None else 0,
                "memTotalMiB": int(round(mem_total)) if mem_total is not None else 0,
                "tempC": temp,
                "powerW": pwr,
                "powerLimitW": plim,
                "processes": procs,
            })
    except Exception:
        gpus_raw = []

if not gpus_raw:
    rc_gpu, gpu_csv, _ = run_cmd([
        "nvidia-smi",
        "--query-gpu=index,uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit",
        "--format=csv,noheader,nounits"
    ], timeout=8)
    if rc_gpu != 0:
        gpu_csv = ""

    rc_apps, apps_csv, _ = run_cmd([
        "nvidia-smi",
        "--query-compute-apps=gpu_uuid,pid,used_memory,process_name",
        "--format=csv,noheader,nounits"
    ], timeout=8)
    if rc_apps != 0:
        apps_csv = ""

    for line in apps_csv.splitlines():
        parts = [x.strip() for x in line.split(",")]
        if len(parts) >= 2 and parts[1].isdigit():
            all_pids.add(parts[1])

    rc_pmon, pmon_out, _ = run_cmd(["nvidia-smi", "pmon", "-c", "1", "-s", "um"], timeout=5)
    if rc_pmon == 0:
        pmon_lines = pmon_out
        for line in pmon_lines.splitlines():
            st = line.strip()
            if not st or st.startswith("#"):
                continue
            cols = st.split()
            if len(cols) >= 3 and cols[1].isdigit():
                all_pids.add(cols[1])

ps_lines = ""
if all_pids:
    unique_pids = sorted(all_pids)
    rc_ps, ps_out, _ = run_cmd(
        ["ps", "-ww", "-o", "pid=,user:32=,etime=,args=", "-p", ",".join(unique_pids)],
        timeout=5
    )
    if rc_ps == 0:
        ps_lines = ps_out

# 2. Build /proc parent -> children map once
children_map = {}
try:
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        pid = int(entry)
        try:
            with open(f"/proc/{pid}/stat", "r", errors="ignore") as f:
                stat = f.read()
            rp = stat.rfind(")")
            if rp == -1:
                continue
            fields = stat[rp + 2:].split()
            if len(fields) >= 2:
                ppid = int(fields[1])
                children_map.setdefault(ppid, []).append(pid)
        except Exception:
            continue
except Exception:
    pass

def get_descendants(root_pid, max_nodes=256):
    out = []
    stack = [root_pid]
    seen = set()
    while stack and len(out) < max_nodes:
        cur = stack.pop()
        if cur in seen:
            continue
        seen.add(cur)
        out.append(cur)
        for ch in children_map.get(cur, ()):
            if ch not in seen:
                stack.append(ch)
    return out

def read_cmdline(pid):
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            raw = f.read()
        return raw.replace(b"\x00", b" ").decode("utf-8", "ignore").strip()
    except Exception:
        return ""

def read_env_map(pid):
    env = {}
    try:
        with open(f"/proc/{pid}/environ", "rb") as f:
            raw = f.read()
        for part in raw.split(b"\x00"):
            if b"=" in part:
                k, v = part.split(b"=", 1)
                ks = k.decode("utf-8", "ignore")
                if ks in ("HOME", "ANTIGRAVITY_APP_DATA_DIR"):
                    env[ks] = v.decode("utf-8", "ignore")
    except Exception:
        pass
    return env

PRESENCE_RE = re.compile(r"^(.*)/presence/([0-9a-fA-F]{8}-[0-9a-fA-F-]{27,})\.lock$")
CONV_ARG_RE = re.compile(r"(?:--conversation|--resume|-r)(?:=|\s+)([0-9a-fA-F]{8}-[0-9a-fA-F-]{27,})")

settings_cache = {}
def get_editor_mode(app_data_dir):
    if not app_data_dir:
        return None
    if app_data_dir in settings_cache:
        return settings_cache[app_data_dir]
    mode = None
    settings_path = os.path.join(app_data_dir, "settings.json")
    try:
        with open(settings_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            mode = data.get("editorMode") or None
    except Exception:
        mode = None
    settings_cache[app_data_dir] = mode
    return mode

# 3. Tmux panes
rc_tmux, tmux_out, _ = run_cmd([
    "tmux", "list-panes", "-a", "-F",
    "#{pane_id}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_pid}\t#{pane_current_command}\t#{pane_title}\t#{pane_current_path}"
], timeout=6)

panes = []
if rc_tmux == 0:
    for line in tmux_out.splitlines():
        if not line.strip():
            continue
        cols = line.split("\t")
        if len(cols) < 8:
            continue
        pane_id, session, win_idx, pane_idx, pane_pid_s, cur_cmd, title, cwd = cols[:8]
        pane_pid = int(pane_pid_s) if pane_pid_s.isdigit() else None

        child_commands = []
        conversation_id = None
        app_data_dir = None

        if pane_pid is not None:
            desc = get_descendants(pane_pid)
            for dpid in desc:
                cmdline = read_cmdline(dpid)
                if cmdline:
                    child_commands.append(cmdline[:240])
                # Check if this descendant is an agy process (or pane command is agy)
                base_tok = os.path.basename(cmdline.split()[0]) if cmdline else ""
                is_agy_proc = (
                    base_tok == "agy"
                    or re.match(r"^agy\d+$", base_tok) is not None
                    or cur_cmd.lower() == "agy"
                )
                if is_agy_proc and not conversation_id:
                    fd_dir = f"/proc/{dpid}/fd"
                    try:
                        for fd in os.listdir(fd_dir):
                            try:
                                target = os.readlink(f"{fd_dir}/{fd}")
                                m = PRESENCE_RE.match(target)
                                if m:
                                    app_data_dir = m.group(1)
                                    conversation_id = m.group(2)
                                    break
                            except Exception:
                                continue
                    except Exception:
                        pass
                if is_agy_proc and not app_data_dir:
                    env_map = read_env_map(dpid)
                    if env_map.get("ANTIGRAVITY_APP_DATA_DIR"):
                        app_data_dir = env_map["ANTIGRAVITY_APP_DATA_DIR"]
                    elif env_map.get("HOME"):
                        cand = os.path.join(env_map["HOME"], ".gemini", "antigravity-cli")
                        if os.path.isdir(cand):
                            app_data_dir = cand
                if not conversation_id and cmdline:
                    mc = CONV_ARG_RE.search(cmdline)
                    if mc:
                        conversation_id = mc.group(1)

        if not conversation_id and title:
            mt = CONV_ARG_RE.search(title)
            if mt:
                conversation_id = mt.group(1)

        if not app_data_dir and (cur_cmd.lower() == "agy" or title.lower().startswith("agy")):
            default_dir = os.path.expanduser("~/.gemini/antigravity-cli")
            if os.path.isdir(default_dir):
                app_data_dir = default_dir

        editor_mode = get_editor_mode(app_data_dir) if app_data_dir else None

        # Capture visible pane screen (35 lines back for AI-like panes, 12 for regular shells)
        low_cmd = cur_cmd.lower()
        looks_ai = (
            low_cmd in ("agy", "codex", "opencode", "claude", "gemini", "node", "dsh-tui")
            or title.startswith("OC |")
            or title.startswith("✦")
            or title.lower().startswith("agy")
            or any(k in " ".join(child_commands).lower() for k in ("agy", "codex", "opencode", "claude", "gemini", "dsh-tui"))
        )
        cap_args = ["tmux", "capture-pane", "-p", "-t", pane_id]
        if looks_ai:
            cap_args = ["tmux", "capture-pane", "-p", "-S", "-35", "-t", pane_id]
        else:
            cap_args = ["tmux", "capture-pane", "-p", "-S", "-12", "-t", pane_id]
        rc_cap, cap_out, _ = run_cmd(cap_args, timeout=3)
        capture = cap_out if rc_cap == 0 else ""

        panes.append({
            "tmuxPaneId": pane_id,
            "session": session,
            "windowIndex": int(win_idx) if win_idx.isdigit() else 0,
            "paneIndex": int(pane_idx) if pane_idx.isdigit() else 0,
            "panePid": pane_pid,
            "currentCommand": cur_cmd,
            "title": title,
            "cwd": cwd,
            "childCommands": child_commands[:12],
            "conversationId": conversation_id,
            "appDataDir": app_data_dir,
            "editorMode": editor_mode,
            "capture": capture,
        })

# 4. Disk headroom on $HOME and /data (plus /mnt/data if distinct mount)
df_targets = []
for cand in (os.path.expanduser("~"), "/data", "/mnt/data"):
    if cand and os.path.exists(cand) and cand not in df_targets:
        df_targets.append(cand)
df_text = ""
if df_targets:
    rc_df, df_out, _ = run_cmd(["df", "-P", "-B1"] + df_targets, timeout=4)
    if rc_df == 0:
        df_text = df_out

print(json.dumps({
    "gpusRaw": gpus_raw,
    "gpuCsv": gpu_csv,
    "appsCsv": apps_csv,
    "pmonLines": pmon_lines,
    "psLines": ps_lines,
    "dfText": df_text,
    "panes": panes,
}, ensure_ascii=False))
PYEOF
`;

/**
 * Collect GPU + tmux + AI agent telemetry from a remote SSH host in a single batched round-trip.
 * Never throws: returns `{ reachable: false, error, gpus: [], panes: [], ... }` on SSH failure.
 *
 * @param {string} host
 * @param {object} [opts]
 * @param {string} [opts.controlDir]
 * @param {number} [opts.timeoutMs=15000]
 */
export async function collectHostTelemetry(host, { controlDir, timeoutMs = 15000 } = {}) {
  const started = Date.now();
  const collectedAt = new Date().toISOString();

  try {
    const res = await sshExec(host, REMOTE_TELEMETRY_SCRIPT, {
      controlDir,
      timeoutMs,
    });

    const latencyMs = Date.now() - started;
    const rawStdout = res.stdout.trim();
    if (!rawStdout) {
      return {
        host,
        reachable: false,
        error: 'Empty telemetry output from remote host',
        collectedAt,
        latencyMs,
        disks: [],
        gpus: [],
        panes: [],
      };
    }

    // Extract the JSON line (tolerant of any login banner/motd lines before JSON)
    let payload = null;
    const lines = rawStdout.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const candidate = lines[i].trim();
      if (candidate.startsWith('{') && candidate.endsWith('}')) {
        try {
          payload = JSON.parse(candidate);
          break;
        } catch {
          // keep trying
        }
      }
    }
    if (!payload) {
      payload = JSON.parse(rawStdout);
    }

    return normalizeTelemetryPayload(host, payload, {
      collectedAt,
      latencyMs,
    });
  } catch (err) {
    return {
      host,
      reachable: false,
      error: err?.message || String(err),
      collectedAt,
      latencyMs: Date.now() - started,
      disks: [],
      gpus: [],
      panes: [],
    };
  }
}
