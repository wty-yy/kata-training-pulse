<div align="center">
  <h1>Kata Training Pulse</h1>
  <p><strong>零依赖 Node.js 多服务器 GPU 训练监控、Shadow Fork 只读 AI 进度分析与人工介入调度控制台</strong></p>
  <p><a href="README.md">🌎 English</a>&nbsp;&nbsp;·&nbsp;&nbsp;<strong>🇨🇳 中文</strong></p>
  <p>
    <a href="https://github.com/wty-yy/kata-portal"><img src="https://img.shields.io/badge/Kata_AI_Tool_Stack-kata--portal-2563EB?style=flat-square&logo=stackblitz&logoColor=white" alt="Kata AI Tool Stack"></a>
    <img src="https://img.shields.io/badge/OS-Linux-334155?style=flat-square&logo=linux&logoColor=white" alt="OS: Linux">
    <img src="https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22+">
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="License: MIT"></a>
  </p>
</div>

该仓库属于 **Kata AI Tool Stack**，提供零 npm 依赖的 Node.js 22+ 网页控制台，用于跨 SSH 服务器汇总 GPU 与 tmux 训练状态，以默认无侵入的 Shadow Fork 方式分析监控中的 AI 会话（`agy`、`codex`、`claude`、`opencode`），并在多阶段甘特时间线与消息队列中跟踪人工介入节点。

## 界面预览

<table>
  <tr>
    <th width="76%">桌面端</th>
    <th width="24%">移动端</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/desktop-zh.png" alt="桌面端控制台预览（中文）" height="420"></td>
    <td align="center"><img src="docs/assets/mobile-zh.png" alt="移动端控制台预览（中文）" height="420"></td>
  </tr>
</table>

## 核心特性

- **多主机 GPU 与 tmux 遥测**：基于 SSH `ControlMaster` 复用连接，定期采集多台主机的 GPU 利用率、显存、温度、功耗、计算进程、磁盘余量与 tmux 窗格，自动识别运行中的 AI 代理会话。
- **Shadow Fork 只读分析（默认）**：单次只读 SSH 采集远端会话日志（`transcript.jsonl`）、Swarm 看板、同会话训练窗格与实时 GPU 指标，由本地无头 `agy --print --json-schema` 输出结构化阶段报告并具备规则回退，不向远端主对话注入按键；需要时可显式启用 `mode: "live"`（含远端磁盘余量安全检查）。
- **全局甘特时间线与人工介入队列**：通过 SSE 实时推送状态增量，支持 `12h` / `24h` / `48h` / `7d` 缩放、任务与主机拖拽排序、人工介入标记与确认/推迟，并在绑定 GPU 连续空闲或达到 ETA 时自动触发 Shadow Fork 同步。
- **Webhook 推送触发**：训练脚本或外部钩子可通过 `POST /api/notify` 按主机 + CUDA 编号或 `paneKey` 即时刷新遥测并同步阶段报告。
- **内置网页 AI 终端与中英双语响应式界面**：内置基于 Python PTY 与 RFC 6455 WebSocket 的持久化 `agy` 交互终端（前端内置 `xterm.js`），支持内置中/英文界面切换（顶栏语言切换按钮、`?lang=zh-CN` / `?lang=en`、`localStorage` 记忆与浏览器语言自动识别）、亮暗主题切换及桌面/移动端自适应布局。

## 快速开始

运行环境需要 Node.js `>= 22.0.0`、指向目标训练主机的免密 SSH（支持解析 `~/.ssh/config`），以及远端 `tmux`；Shadow Fork AI 推理与内置网页终端可选依赖本地 `agy` CLI 和 Python 3。

```bash
# 克隆仓库
git clone https://github.com/wty-yy/kata-training-pulse.git
cd kata-training-pulse

# 可选：复制示例配置作为初始主机与窗格模板（也可启动后在网页中直接添加）
mkdir -p data && cp config.example.json data/config.json

# 默认监听 0.0.0.0:3800（本机与局域网均可访问）
./scripts/start.sh start

# 仅限本机访问
HOST=127.0.0.1 PORT=3800 ./scripts/start.sh start

# 常用生命周期管理命令
./scripts/start.sh status
./scripts/start.sh logs -f
./scripts/start.sh restart
./scripts/start.sh stop
```

启动后访问 `http://127.0.0.1:3800` 或 `./scripts/start.sh status` 输出的 `http://<LAN_IP>:3800`，也可以通过 `npm start` 直接在前台运行。

### 作为 `systemd` 用户服务运行

复制 [deploy/training-pulse.service.example](deploy/training-pulse.service.example) 并按需调整路径后启用后台常驻服务：

```bash
mkdir -p ~/.config/systemd/user
cp deploy/training-pulse.service.example ~/.config/systemd/user/training-pulse.service
systemctl --user daemon-reload
systemctl --user enable --now training-pulse.service
```

### 训练完成 Webhook 通知

训练脚本结束某一阶段时，可向服务推送通知以立即刷新对应主机遥测并执行 Shadow Fork 分析：

```bash
# 按主机名与 CUDA 卡号触发（例如 gpu-node-a 的 GPU 0）
curl -fsS -X POST http://127.0.0.1:3800/api/notify \
  -H 'Content-Type: application/json' \
  -d '{"host":"gpu-node-a","gpu":0,"reason":"stage 2 finished"}'

# 或按显式 paneKey 触发
curl -fsS -X POST http://127.0.0.1:3800/api/notify \
  -H 'Content-Type: application/json' \
  -d '{"paneKey":"gpu-node-a::rl-train:1.1","reason":"8000 iter completed"}'
```

## 配置

该服务通过环境变量与 `${DATA_DIR}/config.json` 配置（字段格式见 [config.example.json](config.example.json)），运行期状态、SSH 控制套接字、PID 与日志均保存在 `${DATA_DIR}` 下且不会提交到仓库。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | HTTP 监听地址；仅本机使用时设为 `127.0.0.1` |
| `PORT` | `3800` | HTTP / SSE / WebSocket 服务端口 |
| `DATA_DIR` | `./data` | 持久化目录，存放 `config.json`、`state.json`、`ssh_ctl/`、`server.pid` 与 `server.log` |
| `SSH_CONFIG_PATH` | `~/.ssh/config` | 主机发现读取的 SSH 配置文件路径 |
| `TRAINING_PULSE_TMUX_SESSION` | `trainmon_site_ai` | 内置网页 AI 交互终端使用的本地 tmux 会话名 |
| `AGY_READONLY_MODEL` | `gemini-4-hydrogen-low` | Shadow Fork 本地无头分析使用的默认模型 |
| `AGY_READONLY_CONCURRENCY` | `6` | Shadow Fork 本地并发分析上限 |
| `NODE_BIN` | `node` | `scripts/start.sh` 启动服务时调用的 Node.js 可执行文件 |

## 目录与主要接口

- `src/server.js`：原生 Node.js HTTP / SSE / WebSocket 服务端、定时轮询、自动同步与 REST API。
- `src/ssh_collector.js`：基于 SSH `ControlMaster` 的 GPU、磁盘、tmux 窗格与 AI 会话采集器。
- `src/ai_querier.js` 与 `src/schema.js`：Shadow Fork 只读分析、可选 `live` 查询、Prompt 模板与 JSON 报告解析校验。
- `src/store.js`：原子写入 `config.json` / `state.json` 与 `~/.ssh/config` 主机发现。
- `src/site_assistant.js`、`src/site_terminal.js`、`src/pty_bridge.py`：内置网页 AI 助手与 RFC 6455 WebSocket PTY 终端桥接。
- `public/`：无构建静态前端（三栏工作台、多阶段甘特图、主机 GPU 卡片、详情抽屉、管理弹窗与 `public/vendor/xterm/`）。
- `scripts/start.sh`：后台生命周期管理脚本（`start`、`stop`、`restart`、`status`、`logs`）。
- `deploy/training-pulse.service.example`：参数化 `systemd --user` 单元模板，用于后台常驻运行。

核心接口包括 `GET /api/health`、`GET /api/state`、`GET /api/events`（SSE）、`POST /api/telemetry/refresh`、`POST /api/servers`、`POST /api/panes/pin`、`POST /api/query`、`POST /api/query-all`、`POST /api/notify`、`POST /api/interventions/ack`、`PUT /api/settings` 以及 `WS /api/assistant/terminal/ws`。

---

属于 **Kata AI Tool Stack** — 完整工具栈与统一主面板见 [kata-portal](https://github.com/wty-yy/kata-portal)。
