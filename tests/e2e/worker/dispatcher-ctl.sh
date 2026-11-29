#!/usr/bin/env bash
set -euo pipefail

PID_FILE="/tmp/dispatcher.pid"
LOG_FILE="/tmp/dispatcher.log"
ENV_FILE="/tmp/dispatcher.env"

is_running() {
  if [ ! -f "$PID_FILE" ]; then
    return 1
  fi
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

cmd_start() {
  if is_running; then
    return 0
  fi
  # shellcheck disable=SC1090
  [ -f "$ENV_FILE" ] && source "$ENV_FILE"
  touch "$LOG_FILE"
  # Detach stdio completely so `docker compose exec` returns immediately.
  nohup node /workspace/src/dispatcher.ts --machine "${SWARM_MACHINE:-worker-1}" \
    </dev/null >>"$LOG_FILE" 2>&1 &
  local pid=$!
  printf '%s\n' "$pid" >"$PID_FILE"

  # Brief check that the process stayed alive past immediate startup.
  sleep 0.2
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "[dispatcher-ctl] dispatcher exited immediately" >&2
    tail -n 40 "$LOG_FILE" >&2 || true
    exit 1
  fi
}

cmd_stop() {
  local sig="TERM"
  if [ "${1:-}" = "--kill" ]; then
    sig="KILL"
  fi
  if ! is_running; then
    rm -f "$PID_FILE"
    return 0
  fi
  local pid
  pid="$(cat "$PID_FILE")"
  kill "-${sig}" "$pid" 2>/dev/null || true

  for _ in $(seq 1 100); do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$PID_FILE"
      return 0
    fi
    sleep 0.1
  done

  kill -KILL "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do
    if ! kill -0 "$pid" 2>/dev/null; then
      break
    fi
    sleep 0.1
  done
  rm -f "$PID_FILE"
}

reset_repo() {
  local repo_dir="$1"
  if [ -d "${repo_dir}/.git" ]; then
    (
      cd "$repo_dir"
      local root_sha
      root_sha="$(git rev-list --max-parents=0 HEAD | tail -n 1)"
      if [ "$(git rev-parse HEAD)" != "$root_sha" ] || [ -n "$(git status --porcelain)" ]; then
        git checkout --force main >/dev/null 2>&1 || true
        git reset --hard "$root_sha" >/dev/null 2>&1 || true
        git clean -fd >/dev/null 2>&1 || true
      fi
    )
  fi
}

close_all_tabs() {
  if [ "${SWARM_RUNTIME:-herdr}" = "rex" ]; then
    node -e '
      const { execFileSync } = require("node:child_process");
      const ls = JSON.parse(execFileSync("rex", ["ls", "--json"], { encoding: "utf8" }));
      for (const s of ls.sessions ?? []) {
        let wins = [];
        try {
          wins = JSON.parse(execFileSync("rex", ["window", "ls", "-s", s.session_id, "--json"], { encoding: "utf8" })).windows ?? [];
        } catch {}
        for (const w of wins) {
          try { execFileSync("rex", ["window", "close", w.window_id], { stdio: "ignore" }); } catch {}
        }
      }
    ' >/dev/null 2>&1 || true
  else
    node -e '
      const { execFileSync } = require("node:child_process");
      const res = JSON.parse(execFileSync("herdr", ["tab", "list"], { encoding: "utf8" }));
      for (const t of res.result?.tabs ?? []) {
        try { execFileSync("herdr", ["tab", "close", t.tab_id], { stdio: "ignore" }); } catch {}
      }
    ' >/dev/null 2>&1 || true
  fi
}

cmd_reset() {
  local start_after=1
  if [ "${1:-}" = "--no-start" ]; then
    start_after=0
  fi
  # shellcheck disable=SC1090
  [ -f "$ENV_FILE" ] && source "$ENV_FILE"
  cmd_stop
  close_all_tabs
  rm -f "/var/lib/swarm/dispatcher-${SWARM_MACHINE:-worker-1}.json" \
        "/var/lib/swarm/dispatcher-${SWARM_MACHINE:-worker-1}.json."* \
        /tmp/e2e-gate-*
  rm -rf /var/lib/swarm/repos/.swarm-worktrees
  if [ -f /var/lib/swarm/config/swarm.json.default ]; then
    cp /var/lib/swarm/config/swarm.json.default /var/lib/swarm/config/swarm.json
  fi
  reset_repo /var/lib/swarm/repos/demo-app
  reset_repo /var/lib/swarm/repos/reviewed-app
  reset_repo /var/lib/swarm/repos/worktree-app
  if [ -d /var/lib/swarm/repos/worktree-app/.git ]; then
    git -C /var/lib/swarm/repos/worktree-app worktree prune >/dev/null 2>&1 || true
  fi
  : >"$LOG_FILE"
  if [ "$start_after" -eq 1 ]; then
    cmd_start
  fi
}

case "${1:-}" in
  start)
    cmd_start
    ;;
  stop)
    cmd_stop "${2:-}"
    ;;
  restart)
    cmd_stop "${2:-}"
    cmd_start
    ;;
  reset)
    cmd_reset "${2:-}"
    ;;
  status)
    if is_running; then
      echo "running $(cat "$PID_FILE")"
    else
      echo "stopped"
      exit 1
    fi
    ;;
  *)
    echo "Usage: dispatcher-ctl {start|stop [--kill]|restart [--kill]|reset [--no-start]|status}" >&2
    exit 2
    ;;
esac
