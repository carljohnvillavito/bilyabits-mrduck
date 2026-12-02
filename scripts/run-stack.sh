#!/usr/bin/env bash
# Run the API and its tunnel as one supervised pair.
#
#   ./scripts/run-stack.sh                 # throwaway *.trycloudflare.com hostname
#   TUNNEL_NAME=bilyabits-mrduck ./scripts/run-stack.sh   # named tunnel, stable host
#
# This is the no-Docker path: Termux on Android cannot run containers, so the
# same two processes are started directly and restarted when either dies. The
# tunnel is a separate process on purpose - if the API crashes, the tunnel must
# survive so the public URL does not rotate.
#
# Env:
#   API_KEY        required unless server/.env defines it
#   PORT           default 3000
#   TUNNEL_NAME    named tunnel to run; omit for a quick tunnel
#   DUCK_DEBUG     1 to log upstream retries and outbound body sizes
#
# Logs: .run/api.log, .run/tunnel.log
# Stop: ./scripts/run-stack.sh stop
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
RUN="$ROOT/.run"
PORT="${PORT:-3000}"

mkdir -p "$RUN"

stop_all() {
  for f in api tunnel; do
    pidfile="$RUN/$f.pid"
    if [ -f "$pidfile" ]; then
      pid="$(cat "$pidfile")"
      # Kill by PID, never by pattern: pkill -f matches the invoking shell on
      # Android and takes the caller down with it.
      if kill -0 "$pid" 2>/dev/null; then kill "$pid" 2>/dev/null || true; fi
      rm -f "$pidfile"
    fi
  done
  echo "stopped"
}

if [ "${1:-}" = "stop" ]; then
  stop_all
  exit 0
fi

if [ -f "$RUN/api.pid" ] || [ -f "$RUN/tunnel.pid" ]; then
  echo "already running (use '$0 stop' first)" >&2
  exit 1
fi

if [ -z "${API_KEY:-}" ] && [ ! -f server/.env ]; then
  echo "API_KEY is not set and server/.env does not exist" >&2
  exit 1
fi

echo "==> api on :$PORT"
(
  cd server
  exec node src/index.js
) >>"$RUN/api.log" 2>&1 &
echo $! >"$RUN/api.pid"

for _ in $(seq 1 30); do
  if curl -fsS -m 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then break; fi
  sleep 1
done
if ! curl -fsS -m 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
  echo "api did not become healthy; last log lines:" >&2
  tail -20 "$RUN/api.log" >&2
  stop_all
  exit 1
fi
echo "    healthy"

echo "==> tunnel"
# Three ways to expose the port, in order of durability:
#   TUNNEL_TOKEN  named tunnel by token - headless, stable, no browser login
#   TUNNEL_NAME   named tunnel by name  - requires a prior `cloudflared tunnel login`
#   neither       quick tunnel          - throwaway host, rate limited per IP
if [ -n "${TUNNEL_TOKEN:-}" ]; then
  TUNNEL_TOKEN="$TUNNEL_TOKEN" cloudflared tunnel --no-autoupdate --protocol http2 run >>"$RUN/tunnel.log" 2>&1 &
elif [ -n "${TUNNEL_NAME:-}" ]; then
  cloudflared tunnel --no-autoupdate run "$TUNNEL_NAME" >>"$RUN/tunnel.log" 2>&1 &
else
  cloudflared tunnel --no-autoupdate --url "http://127.0.0.1:$PORT" >>"$RUN/tunnel.log" 2>&1 &
fi
echo $! >"$RUN/tunnel.pid"

# The quick-tunnel hostname is printed asynchronously by cloudflared, and the
# provisioning call can fail outright (HTTP 429 from the tunnel store when the
# source IP has asked for too many throwaway tunnels). Report what actually
# happened instead of assuming the tunnel came up.
for _ in $(seq 1 40); do
  url="$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' "$RUN/tunnel.log" | head -1 || true)"
  [ -n "$url" ] && break
  kill -0 "$(cat "$RUN/tunnel.pid")" 2>/dev/null || break
  sleep 1
done

if [ -n "${url:-}" ]; then
  echo "    $url"
  printf '%s\n' "$url" >"$RUN/url.txt"
  if curl -fsS -m 15 "$url/health" >/dev/null 2>&1; then
    echo "    public /health ok"
  else
    echo "    public /health did not answer yet (edge propagation)" >&2
  fi
elif [ -n "${TUNNEL_TOKEN:-}" ] || [ -n "${TUNNEL_NAME:-}" ]; then
  echo "    named tunnel running; public hostname is set in the Cloudflare dashboard"
else
  echo "tunnel failed to provision:" >&2
  tail -3 "$RUN/tunnel.log" >&2
  if grep -q "status 429" "$RUN/tunnel.log"; then
    cat >&2 <<'MSG'

  The anonymous tunnel store is rate limited per source IP; this address has
  asked for too many throwaway tunnels. A named tunnel does not touch that
  quota and does not need a browser if it is started from its token:

    cloudflared tunnel create bilyabits-mrduck      # once, needs a domain on CF
    cloudflared tunnel token bilyabits-mrduck       # prints the token
    TUNNEL_TOKEN=eyJ... ./scripts/run-stack.sh

  Map the tunnel's public hostname to http://localhost:3000 in the Cloudflare
  Zero Trust dashboard before starting it.
MSG
  fi
  stop_all
  exit 1
fi

cat <<EOF

running. logs: .run/api.log .run/tunnel.log
stop with: $0 stop
EOF
