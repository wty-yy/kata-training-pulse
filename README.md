<div align="center">
  <h1>Kata Training Pulse</h1>
  <p><strong>Zero-dependency Node.js web console for multi-server GPU training telemetry, Shadow Fork AI progress analysis, and human intervention tracking</strong></p>
  <p><strong>🌎 English</strong>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="README.zh-CN.md">🇨🇳 中文</a></p>
  <p>
    <a href="https://github.com/wty-yy/kata-portal"><img src="https://img.shields.io/badge/Kata_AI_Tool_Stack-kata--portal-2563EB?style=flat-square&logo=stackblitz&logoColor=white" alt="Kata AI Tool Stack"></a>
    <img src="https://img.shields.io/badge/OS-Linux-334155?style=flat-square&logo=linux&logoColor=white" alt="OS: Linux">
    <img src="https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22+">
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="License: MIT"></a>
  </p>
</div>

Part of the **Kata AI Tool Stack**, this repository provides a zero-npm-dependency Node.js 22+ web console that aggregates GPU and tmux training telemetry across SSH servers, analyzes supervising AI sessions (`agy`, `codex`, `claude`, `opencode`) via non-intrusive Shadow Fork reads by default, and tracks upcoming human intervention points on a multi-stage Gantt timeline and priority queue.

## Preview

<table>
  <tr>
    <th width="76%">Desktop</th>
    <th width="24%">Mobile</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/desktop-en.png" alt="Desktop dashboard preview (English)" height="420"></td>
    <td align="center"><img src="docs/assets/mobile-en.png" alt="Mobile dashboard preview (English)" height="420"></td>
  </tr>
</table>

## Features

- **Multi-host GPU & tmux telemetry**: Reuses SSH `ControlMaster` connections to collect GPU utilization, VRAM, temperature, power draw, active compute processes, disk headroom, and tmux panes while detecting active AI agent sessions.
- **Shadow Fork read-only analysis (default)**: Harvests remote `transcript.jsonl`, Swarm boards, sibling training panes, pane output, and live GPU telemetry in a single read-only SSH pass, then runs a local headless `agy --print --json-schema` analyst with deterministic fallback without sending keystrokes to remote sessions; explicit `mode: "live"` injection remains optional with a remote disk safety guard.
- **Global Gantt timeline & intervention queue**: Streams incremental updates over SSE with `12h` / `24h` / `48h` / `7d` zoom, drag-and-drop server/task ordering, intervention acknowledge/snooze actions, and automatic Shadow Fork refresh on bound-GPU idle detection or ETA arrival.
- **Push notification webhook**: Training scripts and hooks can call `POST /api/notify` by host + CUDA index or `paneKey` to trigger an immediate telemetry refresh and Shadow Fork report sync.
- **Embedded web AI terminal & bilingual responsive UI**: Includes a persistent `agy` interactive terminal via a Python PTY bridge, pure RFC 6455 WebSocket server, and vendored `xterm.js`, plus built-in English/Chinese (`EN` / `中文`) language switching (header toggle, `?lang=en` / `?lang=zh-CN`, `localStorage`, and browser auto-detection), light/dark themes, and responsive desktop/mobile layouts.

## Quick Start

Requires Node.js `>= 22.0.0`, passwordless SSH access to target training hosts (`~/.ssh/config` auto-discovery supported), and remote `tmux`. Local `agy` CLI and Python 3 are optional and enable Shadow Fork LLM inference and the embedded web terminal.

```bash
# Clone the repository
git clone https://github.com/wty-yy/kata-training-pulse.git
cd kata-training-pulse

# Optional: copy the example config to seed hosts and panes (or configure via the UI)
mkdir -p data && cp config.example.json data/config.json

# Start on 0.0.0.0:3800 by default (accessible locally and over LAN)
./scripts/start.sh start

# Restrict to localhost only
HOST=127.0.0.1 PORT=3800 ./scripts/start.sh start

# Lifecycle commands
./scripts/start.sh status
./scripts/start.sh logs -f
./scripts/start.sh restart
./scripts/start.sh stop
```

Open `http://127.0.0.1:3800` or the `http://<LAN_IP>:3800` URL printed by `./scripts/start.sh status`. Run `npm start` to launch in the foreground.

### Run as a `systemd` User Service

Copy [deploy/training-pulse.service.example](deploy/training-pulse.service.example), adjust paths if needed, and enable the background service:

```bash
mkdir -p ~/.config/systemd/user
cp deploy/training-pulse.service.example ~/.config/systemd/user/training-pulse.service
systemctl --user daemon-reload
systemctl --user enable --now training-pulse.service
```

### Completion Webhook (`POST /api/notify`)

Notify the console when a training stage completes to refresh host telemetry and run a Shadow Fork sync immediately:

```bash
# Notify by host and CUDA index (for example, GPU 0 on gpu-node-a)
curl -fsS -X POST http://127.0.0.1:3800/api/notify \
  -H 'Content-Type: application/json' \
  -d '{"host":"gpu-node-a","gpu":0,"reason":"stage 2 finished"}'

# Or notify by explicit paneKey
curl -fsS -X POST http://127.0.0.1:3800/api/notify \
  -H 'Content-Type: application/json' \
  -d '{"paneKey":"gpu-node-a::rl-train:1.1","reason":"8000 iter completed"}'
```

## Configuration

Configure the server through environment variables and `${DATA_DIR}/config.json` (see [config.example.json](config.example.json)). Runtime state, SSH control sockets, PID files, and logs stay inside `${DATA_DIR}` and are git-ignored.

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | HTTP bind address; set to `127.0.0.1` for localhost-only access |
| `PORT` | `3800` | HTTP / SSE / WebSocket port |
| `DATA_DIR` | `./data` | Persistence directory for `config.json`, `state.json`, `ssh_ctl/`, `server.pid`, and `server.log` |
| `SSH_CONFIG_PATH` | `~/.ssh/config` | SSH config file parsed for host discovery |
| `TRAINING_PULSE_TMUX_SESSION` | `trainmon_site_ai` | Local tmux session name used by the embedded web AI terminal |
| `AGY_READONLY_MODEL` | `gemini-4-hydrogen-low` | Default model for local headless Shadow Fork analysis |
| `AGY_READONLY_CONCURRENCY` | `6` | Maximum concurrent local Shadow Fork analyses |
| `NODE_BIN` | `node` | Node.js binary invoked by `scripts/start.sh` |

## Layout & Key Endpoints

- `src/server.js`: Native Node.js HTTP / SSE / WebSocket server, background polling, event-driven auto-sync, and REST APIs.
- `src/ssh_collector.js`: SSH `ControlMaster` collector for GPUs, disk headroom, tmux panes, and AI session metadata.
- `src/ai_querier.js` & `src/schema.js`: Shadow Fork read-only analysis, optional `live` query mode, prompt templates, and JSON report parsing/validation.
- `src/store.js`: Atomic JSON persistence for `config.json` / `state.json` and `~/.ssh/config` discovery.
- `src/site_assistant.js`, `src/site_terminal.js`, `src/pty_bridge.py`: Built-in web AI assistant and RFC 6455 WebSocket PTY bridge.
- `public/`: Build-free static frontend (three-column workbench, multi-stage Gantt timeline, per-server GPU cards, detail drawer, management modals, and `public/vendor/xterm/`).
- `scripts/start.sh`: Background lifecycle manager (`start`, `stop`, `restart`, `status`, `logs`).
- `deploy/training-pulse.service.example`: Parameterized `systemd --user` unit template for persistent background execution.

Key endpoints include `GET /api/health`, `GET /api/state`, `GET /api/events` (SSE), `POST /api/telemetry/refresh`, `POST /api/servers`, `POST /api/panes/pin`, `POST /api/query`, `POST /api/query-all`, `POST /api/notify`, `POST /api/interventions/ack`, `PUT /api/settings`, and `WS /api/assistant/terminal/ws`.

---

Part of the **Kata AI Tool Stack** — see the unified portal [kata-portal](https://github.com/wty-yy/kata-portal) for the full suite.
