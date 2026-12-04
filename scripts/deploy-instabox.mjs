#!/usr/bin/env node
// Deploy this service to an InstaBox machine and publish it on an HTTPS URL.
//
//   INSTABOX_API_KEY=ibk_... node scripts/deploy-instabox.mjs
//   INSTABOX_API_KEY=ibk_... API_KEY=sk-mine node scripts/deploy-instabox.mjs
//
// Written against the HTTP API rather than the `instabox` CLI because that CLI
// ships no android/arm64 build, and the phone is where this runs.
//
// Why InstaBox and not the other hosts: its machines are the only datacenter
// egress tested so far that DuckDuckGo answers (duck.ai 200 in 37 ms from the
// machine). Render, Fly, Hugging Face Spaces and HF Jobs all sit behind the
// same block; see the Egress section of the README.
//
// Free plan caveats, all of them load-bearing:
//   - one machine, 4 vCPU / 8 GiB, 20 GiB disk, 100 GiB egress a month
//   - the machine runs at most 120 min at a time, and the free plan grows that to
//     480 while the machine is in use. Reaching it costs a cooldown that
//     escalates 5-20 min -> 60-75 -> 120-135. The idle pause that would reset the
//     run for free did not fire on this template at all: measured 15 hours of a
//     0.00 load average and not one autoSuspendedAt. So the run has to be cycled
//     from off-box, which is what install-systemd.sh arranges (see its header).
//     A request to the published port still resumes an idle pause if one happens;
//     a *manual* suspend stays down until an explicit start.
//   - the URL dies with the machine. It is not a domain you own.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { execFileSync } from "node:child_process";

const BASE = "https://api.instabox.sh";
const KEY = process.env.INSTABOX_API_KEY;
const PORT = Number(process.env.PORT || 3000);
const REMOTE_DIR = "~/app";
const APP_KEY = process.env.API_KEY || `sk-ib-${Math.random().toString(36).slice(2, 12)}`;
const TEMPLATE = process.env.IB_TEMPLATE || "agent-browser";

if (!KEY) {
  console.error("INSTABOX_API_KEY is required (ibk_... from the InstaBox dashboard)");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, body, method = "POST") {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "X-API-Key": KEY,
      "Content-Type": "application/json",
      // Required on every mutating call; a fresh value per call is correct
      // because each call here is its own action, not a retry.
      "Idempotency-Key": `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (res.status >= 400) {
    const err = json.error || {};
    throw new Error(`${method} ${path} -> ${res.status} ${err.code || ""} ${err.message || json.raw || ""}`.trim());
  }
  return json;
}

async function exec(machine, cmd, opts = {}) {
  const r = await api(`/v1/machines/${machine}/exec`, {
    cmd,
    timeoutSeconds: opts.timeoutSeconds || 300,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.envs ? { envs: opts.envs } : {}),
    ...(opts.stdin ? { stdin: opts.stdin } : {}),
  });
  if (r.exitCode !== 0) {
    const err = new Error(`command failed (${r.exitCode}): ${cmd.slice(0, 80)}\n${r.stderr || r.stdout}`);
    err.result = r;
    throw err;
  }
  return r;
}

/** Walk server/ into a tar.gz so the machine gets exactly the tracked sources. */
function packSources() {
  const entries = ["package.json", "package-lock.json", "src"];
  const out = execFileSync("tar", ["-czf", "-", ...entries], {
    cwd: new URL("../server/", import.meta.url).pathname,
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.toString("base64");
}

async function pickMachine() {
  const { machines = [] } = await api("/v1/machines", undefined, "GET");
  const usable = machines.find((m) => m.state !== "deleted" && !m.archivedAt);
  if (usable) {
    console.log(`    reusing ${usable.name} (${usable.id}) state=${usable.state}`);
    if (usable.state === "stopped" || usable.state === "paused") {
      await api(`/v1/machines/${usable.id}/start`, {});
      await waitRunning(usable.id);
    }
    return usable;
  }
  console.log("    creating a machine");
  const created = await api("/v1/machines", { name: "duck-api", templateId: TEMPLATE });
  const id = created.id || (created.machine && created.machine.id);
  await waitRunning(id);
  return { id, name: created.name || "duck-api" };
}

async function waitRunning(id, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const m = await api(`/v1/machines/${id}`, undefined, "GET");
    const state = m.state;
    if (state === "running" && m.runtime && m.runtime.ready) return m;
    if (Date.now() > deadline) throw new Error(`machine ${id} did not become ready (state=${state})`);
    await sleep(3000);
  }
}

async function main() {
  console.log("==> machine");
  const machine = await pickMachine();
  const id = machine.id;

  console.log("==> uploading sources");
  const b64 = packSources();
  console.log(`    ${(b64.length / 1024).toFixed(0)} KiB base64`);
  // stdin is capped at 1 MiB, which is why only the server tree is sent.
  if (b64.length > 1_000_000) throw new Error("payload exceeds the 1 MiB exec stdin cap");
  await exec(
    id,
    `mkdir -p ${REMOTE_DIR} && base64 -d > /tmp/app.tgz && tar xzf /tmp/app.tgz -C ${REMOTE_DIR} && rm -f /tmp/app.tgz`,
    { stdin: b64 },
  );

  console.log("==> installing dependencies");
  await exec(id, `cd ${REMOTE_DIR} && npm ci --omit=dev --no-audit --no-fund 2>&1 | tail -3`, {
    timeoutSeconds: 600,
  });

  console.log("==> installing the systemd units");
  // nohup was the old failure mode: nothing brought the server back after a
  // reboot or a platform power-cycle. The unit does, and it carries the CA paths
  // the template's outbound proxy needs, which the nohup line never set.
  const installer = readFileSync(new URL("./install-systemd.sh", import.meta.url), "utf8");
  await exec(id, `base64 -d > /tmp/install-systemd.sh && chmod +x /tmp/install-systemd.sh && echo staged`, {
    stdin: Buffer.from(installer, "utf8").toString("base64"),
  });
  await exec(
    id,
    `sudo env API_KEY=${APP_KEY} PORT=${PORT} APP_DIR=${REMOTE_DIR.replace("~", "/data/home")} ` +
      `INSTABOX_KEY=${KEY} MACHINE_ID=${id} bash /tmp/install-systemd.sh 2>&1`,
    { timeoutSeconds: 240 },
  );

  console.log("==> publishing the port");
  const pub = await api(`/v1/machines/${id}/ports`, { port: PORT, name: "duck-api", access: "public" });

  console.log("==> verifying the public URL");
  let health = null;
  for (let i = 0; i < 10; i++) {
    try {
      const res = await fetch(`${pub.url}/health`, { signal: AbortSignal.timeout(20000) });
      if (res.ok) {
        health = await res.json();
        break;
      }
    } catch {
      /* edge not routing yet */
    }
    await sleep(3000);
  }

  console.log(`
==> done
    machine   ${id}
    url       ${pub.url}
    api key   ${APP_KEY}
    logs      POST /v1/machines/${id}/exec {"cmd":"tail -50 ${REMOTE_DIR}/server.log"}
    health    ${health ? JSON.stringify(health) : "not answering yet"}

    verify the upstream, which is the whole point of this host:
      curl -s "${pub.url}/diag/upstream"

    stop paying attention to it and the free plan pauses the machine after
    30 minutes idle; the URL answers 503 until something execs in it again.
`);
}

main().catch((e) => {
  console.error(`\nFAILED: ${e.message}`);
  process.exit(1);
});
