#!/usr/bin/env bash
# Deploy this project to Fly.io.
#
#   FLY_API_TOKEN=... ./scripts/deploy-fly.sh
#   FLY_API_TOKEN=... HTTPS_PROXY=http://user:pass@host:port ./scripts/deploy-fly.sh
#
# Env:
#   FLY_API_TOKEN  required for non-interactive use (fly auth token)
#   API_KEY        defaults to a generated sk-fly-* value, printed at the end
#   HTTPS_PROXY    optional sticky residential egress, pushed as a secret
#   REGION         defaults to the fly.toml primary_region (sin)
#
# Egress warning, up front: Fly Machines run in datacenters and DuckDuckGo drops
# SYNs from datacenter ranges. The deployment will serve /health and answer 401s
# correctly; model calls hang until HTTPS_PROXY points at a residential exit.
# Verify with /diag/upstream before assuming the deploy is broken.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

command -v flyctl >/dev/null 2>&1 || command -v fly >/dev/null 2>&1 || {
  echo "flyctl is not installed. On Termux or Linux:" >&2
  echo "  curl -L https://fly.io/install.sh | sh" >&2
  exit 1
}
FLY="$(command -v flyctl || command -v fly)"

API_KEY="${API_KEY:-sk-fly-$(openssl rand -hex 16 2>/dev/null || od -An -N16 -tx1 /dev/urandom | tr -d ' \n')}"
APP="$("$FLY" config show --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).app||"")}catch{}})')"
APP="${APP:-bilyabits-mrduck}"

echo "==> app: $APP"
if "$FLY" apps list 2>/dev/null | grep -q "^$APP\b"; then
  echo "    exists"
else
  "$FLY" apps create "$APP"
fi

echo "==> secrets"
"$FLY" secrets set --stage "API_KEY=$API_KEY" >/dev/null
if [ -n "${HTTPS_PROXY:-}" ]; then
  "$FLY" secrets set --stage "HTTPS_PROXY=$HTTPS_PROXY" >/dev/null
  echo "    API_KEY + HTTPS_PROXY staged"
else
  echo "    API_KEY staged (no HTTPS_PROXY: expect the datacenter egress block)"
fi

echo "==> deploy"
"$FLY" deploy --app "$APP" --ha=false

cat <<EOF

==> done
    app       https://$APP.fly.dev
    api key   $API_KEY

    upstream reachability is the only thing worth checking first:
      curl -s "https://$APP.fly.dev/diag/upstream"

    logs:  fly logs -a $APP
    shell: fly ssh console -a $APP
EOF
