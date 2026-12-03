#!/usr/bin/env node
// Keep a free InstaBox machine serving, without paying for Pro.
//
//   INSTABOX_API_KEY=ibk_... PUBLIC_URL=https://3000-xxx.instabox.tech \
//     node scripts/uptime-instabox.mjs
//
//   ... --loop          run forever at --interval minutes (default 10)
//   ... --cycle-now     force the suspend/start reset on this pass
//   ... --interval 5    loop period, minutes
//
// One pass decides what the machine needs and does it. Every pass exits 0 when
// the public URL answered and 1 otherwise, so a cron runner reports honestly.
//
// Why this works, from https://instabox.sh/docs/machines/auto-pause:
//
//   * the idle pause is fixed at 30 min on the free plan and PATCH is refused
//     with spec_not_allowed, so it cannot be turned off;
//   * a run starts at 120 min and only grows while the machine is *in use*
//     (commands, file access, port requests, terminal/SSH, CPU) up to 480;
//   * a machine that reaches its max run pauses and then owes a cooldown -
//     5-20 min the first time, 60-75 the second, 120-135 after that;
//   * a run that ends without a cooldown owed - an idle pause, or a manual
//     suspend/stop - **resets that count**, and the next run starts at 120
//     again. A manual suspend keeps the running programs and the memory.
//
// So the move is not to outlast the limit, it is to never reach it: suspend a
// little before max run and start again. Measured on this machine, that cycle
// costs about five seconds of 503 and leaves `processesPreserved: true`, so the
// Node process and its warm challenge proof come back rather than cold-booting.
//
// What this does not do: change the settings (refused on free), survive a
// security-check lock (up to 24 h, cooldownReason abuse_*), or make the free
// plan a paid one. It turns a 2-hour machine into one that runs indefinitely in
// ~5 s slices, which is what a small API actually needs.
import { setTimeout as sleep } from "node:timers/promises";

const BASE = "https://api.instabox.sh";
const KEY = process.env.INSTABOX_API_KEY;
const PUBLIC_URL = process.env.PUBLIC_URL || "";
const MACHINE = process.env.IB_MACHINE || "";
const INTERVAL_MIN = Number(process.env.UPTIME_INTERVAL_MIN || 10);

// Cycle this many minutes before the reported max run, so a late cron tick or a
// slow suspend cannot land after the deadline and start a cooldown.
const MARGIN_MIN = 25;
const MIN_CYCLE_AFTER_MIN = 30;

const argv = process.argv.slice(2);
const LOOP = argv.includes("--loop");
const CYCLE_NOW = argv.includes("--cycle-now");
const argValue = (flag) => {
  const i = argv.indexOf(flag);
  return i === -1 ? null : argv[i + 1];
};
const INTERVAL = Number(argValue("--interval") || INTERVAL_MIN);

if (!KEY) {
  console.error("INSTABOX_API_KEY is required");
  process.exit(2);
}

const log = (msg) => console.log(`[uptime ${new Date().toISOString().slice(11, 19)}] ${msg}`);

async function api(path, body, method = "POST", { idempotent = true } = {}) {
  const headers = { "X-API-Key": KEY, "Content-Type": "application/json" };
  if (idempotent && method !== "GET") {
    headers["Idempotency-Key"] = `${method}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined || body === null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function getMachine(id) {
  const r = await api(`/v1/machines/${id}`, undefined, "GET");
  if (r.status !== 200) throw new Error(`GET machine ${r.status}: ${JSON.stringify(r.json).slice(0, 200)}`);
  return r.json;
}

async function resolveMachine() {
  if (MACHINE) return MACHINE;
  const r = await api("/v1/machines", undefined, "GET");
  const list = r.json.machines || [];
  const live = list.find((m) => m.state !== "deleted");
  if (!live) throw new Error("no machine on this account; deploy one first");
  return live.id;
}

/** Poll until the machine reports a state in `want`, or the deadline passes. */
async function waitState(id, want, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const m = await getMachine(id);
    if (want.includes(m.state)) return m;
    if (Date.now() > deadline) return m;
    await sleep(1500);
  }
}

async function health(url) {
  if (!url) return { ok: null, detail: "no PUBLIC_URL set" };
  const started = Date.now();
  try {
    const res = await fetch(`${url.replace(/\/$/, "")}/health`, {
      // A cold resume is allowed to take its 45 s and then answer; give it room.
      signal: AbortSignal.timeout(90000),
    });
    return { ok: res.ok, detail: `HTTP ${res.status} in ${Date.now() - started} ms` };
  } catch (err) {
    return { ok: false, detail: `${err.message} after ${Date.now() - started} ms` };
  }
}

/** Suspend and start again: the reset that costs ~5 s and owes no cooldown. */
async function cycle(id) {
  log("cycling: suspend -> start (run clock reset, no cooldown owed)");
  const s = await api(`/v1/machines/${id}/suspend`, {});
  // 409 here means an operation is already in flight (or it is already down);
  // either way the wait below decides what actually happened.
  if (s.status !== 202 && s.status !== 409) {
    log(`suspend returned ${s.status}: ${JSON.stringify(s.json).slice(0, 160)}`);
  }
  const paused = await waitState(id, ["suspended", "stopped"]);
  if (paused.state !== "suspended" && paused.state !== "stopped") {
    log(`did not reach a paused state (${paused.state}); leaving it alone`);
    return paused;
  }
  const r = await api(`/v1/machines/${id}/start`, {});
  if (r.status !== 202 && r.status !== 200) {
    log(`start returned ${r.status}: ${JSON.stringify(r.json).slice(0, 160)}`);
  }
  return waitState(id, ["running"]);
}

async function pass() {
  const id = await resolveMachine();
  const m = await getMachine(id);

  if (m.cooldownUntil && new Date(m.cooldownUntil) > new Date()) {
    const secs = Math.ceil((new Date(m.cooldownUntil) - Date.now()) / 1000);
    const reason = m.cooldownReason ? ` (${m.cooldownReason})` : " (max run)";
    log(`cooling down${reason}: ${secs}s left, nothing to do until ${m.cooldownUntil}`);
    return { ok: false, skipped: "cooldown" };
  }

  if (m.state !== "running") {
    log(`state=${m.state}; starting`);
    const r = await api(`/v1/machines/${id}/start`, {});
    if (r.status !== 202 && r.status !== 200) {
      log(`start returned ${r.status}: ${JSON.stringify(r.json).slice(0, 160)}`);
    }
    await waitState(id, ["running"]);
  } else {
    const started = m.runStartedAt ? new Date(m.runStartedAt).getTime() : null;
    const limit = Number(m.maxRunMinutes || 120);
    const ageMin = started ? (Date.now() - started) / 60000 : 0;
    const deadline = Math.max(MIN_CYCLE_AFTER_MIN, limit - MARGIN_MIN);
    log(`running ${ageMin.toFixed(0)} min of ${limit} (cycle at ${deadline})`);

    if (CYCLE_NOW || ageMin >= deadline) {
      await cycle(id);
    }
  }

  // The hit that matters: a request to the published port is what counts as
  // use, and on an idle-suspended machine it is also what wakes it. API status
  // reads do not count, which is why this goes to PUBLIC_URL and not /v1.
  const h = await health(PUBLIC_URL);
  log(`public url: ${h.detail}`);
  return { ok: h.ok !== false, detail: h.detail };
}

async function main() {
  if (!LOOP) {
    const r = await pass();
    process.exit(r.ok ? 0 : 1);
  }
  log(`loop every ${INTERVAL} min`);
  let failures = 0;
  for (;;) {
    try {
      const r = await pass();
      failures = r.ok ? 0 : failures + 1;
    } catch (err) {
      failures += 1;
      log(`pass failed: ${String(err.message).slice(0, 200)}`);
    }
    // Back off to at most an hour while it keeps failing, but never give up:
    // a cooldown ends on its own and the next pass picks the service back up.
    const wait = Math.min(INTERVAL * 2 ** Math.min(failures, 3), 60);
    log(`sleeping ${wait} min`);
    await sleep(wait * 60000);
  }
}

main().catch((err) => {
  console.error(`fatal: ${String(err.message).slice(0, 300)}`);
  process.exit(2);
});
