#!/data/data/com.termux/files/usr/bin/bash
# Start (or restart) the InstaBox uptime supervisor in its own tmux session.
#
#   ./scripts/uptime-tmux.sh          start, or report that it is already up
#   ./scripts/uptime-tmux.sh stop     stop it
#   ./scripts/uptime-tmux.sh logs     follow the log
#
# Termux has no systemd, so tmux is the supervisor: it keeps the process off the
# shell that launched it, survives the terminal closing, and is easy to inspect.
# A device reboot still kills it — add this script to ~/.termux/boot/ if you want
# it back automatically (Termux:Boot from F-Droid).
set -euo pipefail

SESSION=uptime
ENV_FILE="${UPTIME_ENV:-$HOME/.config/duck-web-api/uptime.env}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
echo "repo: $REPO"

case "${1:-start}" in
  stop)
    tmux kill-session -t "$SESSION" 2>/dev/null && echo "stopped $SESSION" || echo "no $SESSION session"
    exit 0
    ;;
  logs)
    exec tmux attach -t "$SESSION"
    ;;
esac

if [ ! -f "$ENV_FILE" ]; then
  echo "missing $ENV_FILE — it needs INSTABOX_API_KEY and PUBLIC_URL" >&2
  exit 1
fi

if tmux has-session -t "$SESSION" 2>/dev/null; then
  echo "session $SESSION already running; stop it first to reload the env file"
  tmux list-panes -t "$SESSION" -F "  pid #{pane_pid}  #{pane_current_command}"
  exit 0
fi

# `set -a` exports every assignment in the file, so the keys are not on the
# command line where `ps` would show them.
tmux new-session -d -s "$SESSION" -c "$REPO" \
  "set -a; . '$ENV_FILE'; set +a; exec node scripts/uptime-instabox.mjs --loop"

sleep 3
if tmux has-session -t "$SESSION" 2>/dev/null; then
  echo "started $SESSION"
  tmux capture-pane -p -t "$SESSION" | tail -6
else
  echo "session died on start; run it in the foreground to see why:" >&2
  echo "  set -a; . '$ENV_FILE'; set +a; node scripts/uptime-instabox.mjs" >&2
  exit 1
fi
