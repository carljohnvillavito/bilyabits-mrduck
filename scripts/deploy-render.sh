#!/usr/bin/env bash
# Deploy duck-web-api to Render.
#
# Render deploys from a git repository (or a container image), not from a local
# directory, so the code must be pushed first. This script handles the parts
# that can be automated and refuses loudly instead of half-doing it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

need() { command -v "$1" >/dev/null 2>&1 || { echo "missing: $1" >&2; exit 1; }; }

need curl
need node

API="https://api.render.com/v1"
KEY="${RENDER_API_KEY:-}"
SERVICE_ID="${RENDER_SERVICE_ID:-}"

if [ -z "$KEY" ]; then
  cat >&2 <<'EOF'
RENDER_API_KEY is not set.

1. Render dashboard -> Account Settings -> API Keys -> Create API Key
2. export RENDER_API_KEY=rnd_...
3. Push this repo to GitHub (Render deploys from git):
     git init && git add -A && git commit -m "duck-web-api"
     git remote add origin git@github.com:<you>/duck-web-api.git
     git push -u origin main
4. Create the service from the blueprint:
     Dashboard -> New -> Blueprint -> select the repo (uses render.yaml)
5. export RENDER_SERVICE_ID=srv-...   # from the service URL
6. re-run this script
EOF
  exit 2
fi

api() {
  local method="$1" path="$2" body="${3:-}"
  if [ -n "$body" ]; then
    curl -sS -X "$method" "$API$path" \
      -H "Authorization: Bearer $KEY" \
      -H "Content-Type: application/json" \
      -d "$body"
  else
    curl -sS -X "$method" "$API$path" -H "Authorization: Bearer $KEY"
  fi
}

if [ -z "$SERVICE_ID" ]; then
  echo "Resolving services..."
  api GET "/services?limit=100" | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      const rows=JSON.parse(s);
      const hit=rows.find(r=>{const v=r.service||r;return v.name==="duck-web-api";});
      if(!hit){console.error("no service named duck-web-api; create it from render.yaml first");process.exit(1);}
      console.log((hit.service||hit).id);
    });' > /tmp/render-sid
  SERVICE_ID="$(cat /tmp/render-sid)"
fi

echo "Triggering deploy for $SERVICE_ID ..."
DEPLOY=$(api POST "/services/$SERVICE_ID/deploys" '{"clearCache":"do_not_clear"}')
DEPLOY_ID=$(printf '%s' "$DEPLOY" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.id||"");});')

if [ -z "$DEPLOY_ID" ]; then
  echo "deploy trigger failed: $DEPLOY" >&2
  exit 1
fi
echo "deploy: $DEPLOY_ID"
echo "$DEPLOY_ID" > /tmp/render-deploy-id

for _ in $(seq 1 120); do
  sleep 5
  STATUS=$(api GET "/services/$SERVICE_ID/deploys/$DEPLOY_ID" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.status||"unknown");});')
  echo "status: $STATUS"
  case "$STATUS" in
    live) echo "live: https://duck-web-api.onrender.com"; exit 0 ;;
    build_failed|update_failed|canceled|deactivated) echo "deploy failed: $STATUS" >&2; exit 1 ;;
  esac
done

echo "timed out waiting for deploy; check the dashboard" >&2
exit 1
