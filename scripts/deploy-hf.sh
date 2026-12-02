#!/usr/bin/env bash
# Deploy this project to a Hugging Face Space (Docker SDK).
#
#   HF_TOKEN=hf_xxx ./scripts/deploy-hf.sh
#   HF_TOKEN=hf_xxx HF_SPACE=bilyabits-mrduck ./scripts/deploy-hf.sh
#
# The script builds a throwaway tree in dist-hf/ containing only what the Space
# needs (Space README with its YAML frontmatter, Dockerfile, server sources),
# creates the Space if it does not exist, pushes it, and then sets the runtime
# secrets. The GitHub README is never shipped: a Space README must carry the
# `sdk:`/`app_port:` frontmatter, so it is a separate file.
#
# Env:
#   HF_TOKEN      required, needs write scope
#   HF_USER       defaults to the token's account
#   HF_SPACE      defaults to bilyabits-mrduck
#   API_KEY       defaults to a generated sk-hf-* value, printed at the end
#   HTTPS_PROXY   optional sticky residential proxy, pushed as a Space secret
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

: "${HF_TOKEN:?HF_TOKEN is required (create one at https://huggingface.co/settings/tokens with write scope)}"
HF_SPACE="${HF_SPACE:-bilyabits-mrduck}"
API_KEY="${API_KEY:-sk-hf-$(openssl rand -hex 16 2>/dev/null || od -An -N16 -tx1 /dev/urandom | tr -d ' \n')}"
DIST="$ROOT/dist-hf"

if [ -z "${HF_USER:-}" ]; then
  HF_USER="$(curl -fsS -H "Authorization: Bearer $HF_TOKEN" https://huggingface.co/api/whoami-v2 \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write(j.name||"")})')"
  [ -n "$HF_USER" ] || { echo "could not resolve HF account from token; set HF_USER" >&2; exit 1; }
fi
REPO_ID="$HF_USER/$HF_SPACE"
echo "==> target space: $REPO_ID"

echo "==> building dist-hf/"
rm -rf "$DIST"
mkdir -p "$DIST/server"
cp space/README.md "$DIST/README.md"
cp Dockerfile "$DIST/Dockerfile"
cp server/package.json server/package-lock.json "$DIST/server/"
cp -R server/src "$DIST/server/src"
# Never ship local state: .env holds the phone's key, node_modules is rebuilt in
# the image, and _rev is a scratch directory from earlier debugging.
rm -f "$DIST/server/.env"
du -sh "$DIST"

echo "==> ensuring the space exists"
code="$(curl -s -o /dev/null -w '%{http_code}' \
  -H "Authorization: Bearer $HF_TOKEN" "https://huggingface.co/api/spaces/$REPO_ID")"
if [ "$code" = "404" ]; then
  curl -fsS -X POST https://huggingface.co/api/repos/create \
    -H "Authorization: Bearer $HF_TOKEN" \
    -H "Content-Type: application/json" \
    -d "{\"type\":\"space\",\"name\":\"$HF_SPACE\",\"sdk\":\"docker\",\"private\":false}" >/dev/null
  echo "    created $REPO_ID"
elif [ "$code" = "200" ]; then
  echo "    exists, updating"
else
  echo "    unexpected status $code" >&2
  exit 1
fi

echo "==> pushing sources"
cd "$DIST"
git init -q
git checkout -q -b main 2>/dev/null || git checkout -q main
git add -A
git -c user.email="deploy@local" -c user.name="deploy" commit -qm "deploy $(date -u +%Y-%m-%dT%H:%M:%SZ)"
# The Space repo is derived state; its history carries no information worth
# merging, so the push is forced.
git push -q --force "https://$HF_USER:$HF_TOKEN@huggingface.co/spaces/$REPO_ID" main
echo "    pushed"

echo "==> setting secrets"
# Space env is not part of the git tree; it is set through the API (or the
# Settings tab). Re-running this overwrites the previous value.
set_secret() {
  curl -fsS -X POST "https://huggingface.co/api/spaces/$REPO_ID/secrets" \
    -H "Authorization: Bearer $HF_TOKEN" \
    -H "Content-Type: application/json" \
    -d "$(node -e 'const [k,v,d]=process.argv.slice(1);process.stdout.write(JSON.stringify({key:k,value:v,description:d}))' "$1" "$2" "$3")" \
    >/dev/null && echo "    $1 set"
}
set_secret API_KEY "$API_KEY" "bearer token clients send"
set_secret NODE_ENV "production" "runtime mode"
if [ -n "${HTTPS_PROXY:-}" ]; then
  set_secret HTTPS_PROXY "$HTTPS_PROXY" "sticky residential egress"
fi

cat <<EOF

==> done
    space     https://huggingface.co/spaces/$REPO_ID
    app       https://$HF_USER-$HF_SPACE.hf.space
    api key   $API_KEY

    first boot takes a few minutes (npm ci + image build). watch it with:
      curl -s https://huggingface.co/api/spaces/$REPO_ID | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).runtime))'

    then verify the upstream path, which is the part datacenter egress breaks:
      curl -s "https://$HF_USER-$HF_SPACE.hf.space/diag/upstream"
EOF
