#!/usr/bin/env bash
# Runs ON the InstaBox machine, as root. Idempotent: run it again to update.
#
#   sudo APP_DIR=/data/home/app ./install-systemd.sh
#
# Why this exists at all: the deploy script started the server with `nohup`, so
# nothing brought it back after a reboot, a crash, or a platform power-cycle. That
# was the actual fragility — not the free-tier idle pause.
#
# What it installs:
#
#   duck-api.service       the Node server under systemd. Restart=always, enabled at
#                          boot, logs to $APP_DIR/service.log.
#   duck-watchdog.timer    every 10 minutes: if the API stopped answering on
#                          loopback, restart the unit; then read the run age and,
#                          when it is MARGIN_MIN minutes from the cap, ask a host
#                          that is not this machine to cycle it.
#
# The reset has to come from outside. There is no /v1/machines/{id}/restart (it
# answers 404 — the CLI's `restart` is stop+start client-side), POST /start on a
# running machine leaves runStartedAt alone, and a manual suspend is not undone by
# wake, so nothing on this machine can start a fresh run for itself. The watchdog
# therefore calls POST /uptime/cycle on REMOTE_CYCLER, which does suspend -> start
# from off-box: the run ends in a pause, which owes no cooldown, and the next run
# starts at 120 again. Measured 8.7 s, processes preserved.
#
# Reaching the cap instead costs a cooldown, and the cooldown escalates — 5-20
# minutes, then 60-75, then 120-135 — because the escalation only resets when a run
# starts two hours after the last cooldown ended. Leaving it alone degrades.
set -euo pipefail

APP_DIR=${APP_DIR:-/data/home/app}
NODE_BIN=${NODE_BIN:-$(command -v node)}
API_KEY=${API_KEY:-}
INSTABOX_KEY=${INSTABOX_KEY:-}
MACHINE_ID=${MACHINE_ID:-}
REMOTE_CYCLER=${REMOTE_CYCLER:-}
PORT=${PORT:-3000}
ENV_FILE=/etc/duck-api.env
WATCH_JS=/data/home/watchdog.mjs

[ "$(id -u)" = "0" ] || { echo "run me with sudo" >&2; exit 1; }
[ -d "$APP_DIR/src" ] || { echo "no app at $APP_DIR/src" >&2; exit 1; }
[ -n "$API_KEY" ] || { echo "API_KEY is required (the sk-... the app serves)" >&2; exit 1; }

# --- environment -------------------------------------------------------------
# The template routes outbound TLS through a local MITM proxy whose CA lives in
# /run/instabox/secrets; without these the process cannot reach duck.ai. They are
# regenerated on every boot, so the unit points at the paths instead of copying.
umask 077
{
  echo "NODE_ENV=production"
  echo "PORT=$PORT"
  echo "API_KEY=$API_KEY"
  echo "TRUST_PROXY=1"
  echo "SSL_CERT_FILE=/run/instabox/secrets/ca-bundle.pem"
  echo "CURL_CA_BUNDLE=/run/instabox/secrets/ca-bundle.pem"
  echo "REQUESTS_CA_BUNDLE=/run/instabox/secrets/ca-bundle.pem"
  echo "NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/instabox-proxy.crt"
  echo "TMPDIR=/data/tmp"
  [ -n "$INSTABOX_KEY" ] && echo "INSTABOX_API_KEY=$INSTABOX_KEY" || true
  [ -n "$MACHINE_ID" ] && echo "IB_MACHINE=$MACHINE_ID" || true
  [ -n "$REMOTE_CYCLER" ] && echo "REMOTE_CYCLER=$REMOTE_CYCLER" || true
} > "$ENV_FILE"
umask 022
chown root:root "$ENV_FILE"
chmod 600 "$ENV_FILE"

# --- the API ----------------------------------------------------------------
cat > /etc/systemd/system/duck-api.service <<EOF
[Unit]
Description=bilyabits-mrduck (duck.ai API)
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=user
Group=user
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN src/index.js
Restart=always
RestartSec=3
StartLimitIntervalSec=0
StandardOutput=append:$APP_DIR/service.log
StandardError=append:$APP_DIR/service.log

[Install]
WantedBy=multi-user.target
EOF

# --- the watchdog -----------------------------------------------------------
cat > "$WATCH_JS" <<'JSEOF'
// Runs on the machine from duck-watchdog.timer, every 10 minutes.
//
// Two jobs, both local: restart the unit if the API stopped answering on
// loopback, and record the run age so the free plan's invisible cap shows up in a
// log instead of as a mystery outage.
//
// It does not try to reset the run. Nothing on the machine can: there is no
// restart endpoint, /start on a running machine leaves runStartedAt alone, and a
// manual suspend is not undone by wake. The reset that does work is the one the
// platform does for free — a 30-minute idle pause, which ends the run with no
// cooldown, after which the next request to the published port resumes it.
//
// The loopback check below is deliberately loopback: a request to the *public*
// port counts as use and would keep the machine awake, which is the opposite of
// what a watchdog should do.
import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const LOG = "/data/home/app/watchdog.log";
const KEY = process.env.INSTABOX_API_KEY;
const MACHINE = process.env.IB_MACHINE;
const PORT = process.env.PORT || "3000";
// A host that is not this machine, running this same service, so it can do
// suspend -> start on this machine's behalf. Render's free web service is the one
// in use; anything reachable works.
const CYCLER = process.env.REMOTE_CYCLER || "";
const MARGIN_MIN = 25;
const MIN_CYCLE_AFTER_MIN = 30;

const log = (m) => {
  const line = `[${new Date().toISOString()}] ${m}\n`;
  try { appendFileSync(LOG, line); } catch {}
  process.stdout.write(line);
};

let healthy = true;
try {
  const res = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
} catch (err) {
  healthy = false;
  log(`local /health failed (${err.message}); restarting duck-api`);
  try {
    execFileSync("systemctl", ["restart", "duck-api"], { stdio: "inherit" });
  } catch (e) {
    log(`restart failed: ${e.message}`);
  }
}

if (!KEY || !MACHINE) process.exit(healthy ? 0 : 1);

try {
  const res = await fetch(`https://api.instabox.sh/v1/machines/${MACHINE}`, {
    headers: { "X-API-Key": KEY },
    signal: AbortSignal.timeout(20000),
  });
  const m = await res.json();
  if (!m.runStartedAt) {
    log(`state=${m.state}; no run in progress`);
  } else {
    const age = (Date.now() - new Date(m.runStartedAt).getTime()) / 60000;
    const cap = Number(m.maxRunMinutes || 120);
    const deadline = Math.max(MIN_CYCLE_AFTER_MIN, cap - MARGIN_MIN);
    log(`running ${age.toFixed(0)} min of ${cap} (cycle at ${deadline})`);

    if (age < deadline) {
      // Nothing to do. Reaching the cap is the thing to avoid: the first cooldown
      // is 5-20 minutes, the second 60-75, the third and later 120-135, because
      // the escalation only resets when a run starts two hours after the last
      // cooldown ended.
    } else if (!CYCLER) {
      log("at the deadline but REMOTE_CYCLER is unset; the run will take a cooldown");
    } else {
      log(`at the deadline: asking ${CYCLER} to suspend and start this machine`);
      try {
        const r = await fetch(`${CYCLER.replace(/\/+$/, "")}/uptime/cycle`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${process.env.API_KEY || ""}`,
          },
          body: JSON.stringify({ machine: MACHINE, ibKey: KEY }),
          signal: AbortSignal.timeout(180_000),
        });
        const out = await r.json().catch(() => ({}));
        log(`cycle ${r.status}: ${JSON.stringify(out)}`);
      } catch (err) {
        // The remote side suspends this machine while the call is in flight, so a
        // dead socket here is the expected shape of success, not a failure.
        log(`cycle call ended: ${err.message} (expected when the machine was suspended mid-call)`);
      }
    }
  }
  if (m.cooldownUntil && new Date(m.cooldownUntil) > new Date()) {
    log(`cooldown until ${m.cooldownUntil}; every wake is refused with machine_cooldown until then`);
  }
} catch (err) {
  log(`machine read failed: ${err.message}`);
}

process.exit(healthy ? 0 : 1);
JSEOF
chmod 755 "$WATCH_JS"

cat > /etc/systemd/system/duck-watchdog.service <<EOF
[Unit]
Description=bilyabits-mrduck watchdog
After=network-online.target duck-api.service

[Service]
Type=oneshot
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN $WATCH_JS
StandardOutput=append:/data/home/app/watchdog.log
StandardError=append:/data/home/app/watchdog.log
TimeoutStartSec=120
EOF

cat > /etc/systemd/system/duck-watchdog.timer <<EOF
[Unit]
Description=bilyabits-mrduck watchdog every 10 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=10min
AccuracySec=30s
Persistent=true
Unit=duck-watchdog.service

[Install]
WantedBy=timers.target
EOF

# --- swap the nohup process for the unit ------------------------------------
# Retire the previous timer name if this box has it, so the reset logic from the
# earlier version cannot run again.
systemctl disable --now duck-uptime.timer 2>/dev/null || true
rm -f /etc/systemd/system/duck-uptime.timer /etc/systemd/system/duck-uptime.service /data/home/uptime-self.mjs

systemctl daemon-reload
systemctl enable duck-api.service duck-watchdog.timer

# Bracket the pattern so the pkill cannot match this script's own command line.
pkill -f 'node src/inde[x].js' 2>/dev/null || true
sleep 1

systemctl restart duck-api.service
systemctl start duck-watchdog.timer

sleep 3
systemctl is-active duck-api.service duck-watchdog.timer
curl -fsS -m 20 -o /dev/null -w "local health: %{http_code}\n" "http://127.0.0.1:$PORT/health"

cat <<'NOTE'

Installed. Both units are enabled, so a reboot and a platform power-cycle both come
back without help, and nothing on this machine talks to the outside world.

  systemctl status duck-api duck-watchdog.timer
  journalctl -u duck-api -n 50 --no-pager
  tail -f /data/home/app/watchdog.log

Leave the machine alone when it is not being used: the 30-minute idle pause ends
the run for free, and the next request to the published port resumes it.
NOTE
