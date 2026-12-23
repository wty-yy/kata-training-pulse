#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="${DATA_DIR:-$APP_DIR/data}"
SSH_CTL_DIR="$DATA_DIR/ssh_ctl"
PID_FILE="$DATA_DIR/server.pid"
LOG_FILE="$DATA_DIR/server.log"

HOST="${HOST:-0.0.0.0}"
PORT="${PORT:-3800}"
NODE_BIN="${NODE_BIN:-node}"

ensure_dirs() {
  mkdir -p "$DATA_DIR" "$SSH_CTL_DIR"
  chmod 700 "$SSH_CTL_DIR"
}

read_pid() {
  if [[ -f "$PID_FILE" ]]; then
    tr -d '[:space:]' < "$PID_FILE"
  fi
}

is_running() {
  local pid="${1:-}"
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
}

health_host() {
  if [[ "$HOST" == "0.0.0.0" || "$HOST" == "::" ]]; then
    echo "127.0.0.1"
  else
    echo "$HOST"
  fi
}

print_access_urls() {
  local local_url="http://$(health_host):${PORT}"
  echo "  Local: ${local_url}"
  if [[ "$HOST" == "0.0.0.0" || "$HOST" == "::" ]]; then
    local raw_ips ip
    raw_ips="$(hostname -I 2>/dev/null || true)"
    for ip in $raw_ips; do
      # Keep IPv4 only; skip loopback, docker0 (172.17.*), link-local (169.254.*), and tun/proxy (198.18.* / 198.19.*)
      [[ "$ip" == *:* ]] && continue
      [[ "$ip" == 127.* || "$ip" == 172.17.* || "$ip" == 169.254.* || "$ip" == 198.18.* || "$ip" == 198.19.* ]] && continue
      echo "  LAN:   http://${ip}:${PORT}"
    done
  fi
}

check_health() {
  local h
  h="$(health_host)"
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 2 "http://${h}:${PORT}/api/health" >/dev/null 2>&1
  else
    "$NODE_BIN" -e "fetch('http://${h}:${PORT}/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1
  fi
}

cmd_start() {
  ensure_dirs
  local pid
  pid="$(read_pid || true)"
  if is_running "$pid"; then
    echo "Training Pulse is already running (PID $pid, http://${HOST}:${PORT})."
    return 0
  fi
  rm -f "$PID_FILE"

  echo "[$(date -Iseconds)] Starting Training Pulse on http://${HOST}:${PORT} (DATA_DIR=${DATA_DIR}) ..." >> "$LOG_FILE"
  if command -v setsid >/dev/null 2>&1; then
    HOST="$HOST" PORT="$PORT" DATA_DIR="$DATA_DIR" setsid "$NODE_BIN" "$APP_DIR/src/server.js" >> "$LOG_FILE" 2>&1 </dev/null &
  else
    HOST="$HOST" PORT="$PORT" DATA_DIR="$DATA_DIR" nohup "$NODE_BIN" "$APP_DIR/src/server.js" >> "$LOG_FILE" 2>&1 </dev/null &
  fi
  pid=$!
  echo "$pid" > "$PID_FILE"

  local i
  for i in $(seq 1 25); do
    if ! is_running "$pid"; then
      echo "Training Pulse failed to start. Recent logs:" >&2
      tail -n 30 "$LOG_FILE" >&2 || true
      rm -f "$PID_FILE"
      return 1
    fi
    if check_health; then
      echo "Training Pulse started (PID $pid, bound ${HOST}:${PORT})"
      print_access_urls
      return 0
    fi
    sleep 0.2
  done

  echo "Training Pulse process started (PID $pid), still initializing. Check logs: $LOG_FILE"
  return 0
}

cmd_stop() {
  local pid
  pid="$(read_pid || true)"
  if ! is_running "$pid"; then
    rm -f "$PID_FILE"
    echo "Training Pulse is not running."
    return 0
  fi

  kill "$pid" 2>/dev/null || true
  local i
  for i in $(seq 1 25); do
    if ! is_running "$pid"; then
      rm -f "$PID_FILE"
      echo "Training Pulse stopped (PID $pid)."
      return 0
    fi
    sleep 0.2
  done

  kill -9 "$pid" 2>/dev/null || true
  rm -f "$PID_FILE"
  echo "Training Pulse force-stopped (PID $pid)."
}

cmd_status() {
  local pid
  pid="$(read_pid || true)"
  if is_running "$pid"; then
    if check_health; then
      echo "Training Pulse is RUNNING (PID $pid, healthy, bound ${HOST}:${PORT})"
      print_access_urls
    else
      echo "Training Pulse is RUNNING (PID $pid, health check pending on port ${PORT})"
    fi
    return 0
  fi
  echo "Training Pulse is STOPPED."
  return 1
}

cmd_logs() {
  ensure_dirs
  touch "$LOG_FILE"
  if [[ "${1:-}" == "-f" || "${1:-}" == "--follow" ]]; then
    exec tail -n 100 -f "$LOG_FILE"
  else
    tail -n "${1:-80}" "$LOG_FILE"
  fi
}

case "${1:-}" in
  start)
    cmd_start
    ;;
  stop)
    cmd_stop
    ;;
  restart)
    cmd_stop
    cmd_start
    ;;
  status)
    cmd_status
    ;;
  logs)
    shift
    cmd_logs "$@"
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|logs [-f|lines]}" >&2
    echo "Env:   HOST=0.0.0.0 (or 127.0.0.1 for local-only)  PORT=3800  DATA_DIR=./data" >&2
    exit 1
    ;;
esac
