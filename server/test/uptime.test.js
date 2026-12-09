// Regression tests for POST /uptime/cycle.
//
// The bug: the endpoint performed suspend -> start on the machine it was running
// on, so the suspend answered the request, the process died before it could send
// the start, and the box stayed down. Measured: 502 to the caller, twelve 503s on
// the public URL, recovered only by a manual start.
//
// The endpoint now dispatches a workflow to a runner that is not the machine, and
// refuses to cycle itself. These tests pin that shape without touching a network.
//
// Run: node --test test/uptime.test.js

const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { createApp } = require("../src/app");

const fakeClient = {
  stream: async function* () {
    yield "unused";
  },
  models: async () => [],
};

// Boots the real app on an ephemeral port. Everything outside 127.0.0.1 is
// answered by `routes`, so the GitHub and InstaBox calls are observable.
async function serve(t, routes, env = {}) {
  const saved = { ...process.env };
  Object.assign(process.env, env);

  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.startsWith("http://127.0.0.1:")) return realFetch(url, options);
    calls.push({ url: target, method: options.method || "GET", body: options.body, headers: options.headers });
    const handler = routes.find((r) => target.includes(r.match));
    if (handler?.effect) handler.effect();
    const chosen = typeof handler?.reply === "function" ? handler.reply() : handler?.reply;
    const { status = 200, body = {} } = chosen || { status: 404, body: { message: "no route" } };
    // 204 must carry no body at all, and the dispatch answers exactly that.
    if (status === 204) return new Response(null, { status: 204 });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };

  const app = createApp({ client: fakeClient });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    global.fetch = realFetch;
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await new Promise((r) => server.close(r));
  });

  return { base, calls };
}

const post = (base, body) =>
  fetch(`${base}/uptime/cycle`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer sk-test" },
    body: JSON.stringify(body),
  });

test("dispatches the workflow instead of suspending itself", async (t) => {
  const { base, calls } = await serve(
    t,
    [{ match: "api.github.com", reply: { status: 204, body: "" } }],
    { GH_REPO: "owner/ops", GH_TOKEN: "gho_x", GH_WORKFLOW: "uptime.yml", GH_REF: "main" }
  );

  const res = await post(base, {});
  const body = await res.json();

  assert.equal(res.status, 202);
  assert.equal(body.dispatched, true);
  assert.equal(body.repo, "owner/ops");
  assert.equal(body.workflow, "uptime.yml");

  // Exactly one outbound call, to the dispatch endpoint, with the ref in the body.
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /repos\/owner\/ops\/actions\/workflows\/uptime\.yml\/dispatches/);
  assert.equal(calls[0].method, "POST");
  assert.equal(JSON.parse(calls[0].body).ref, "main");

  // Nothing touched InstaBox: no machine read, no suspend.
  assert.ok(!calls.some((c) => c.url.includes("api.instabox.sh")));
});

test("dry run dispatches with dry_run set", async (t) => {
  const { base, calls } = await serve(
    t,
    [{ match: "api.github.com", reply: { status: 204, body: "" } }],
    { GH_REPO: "owner/ops", GH_TOKEN: "gho_x" }
  );

  const res = await post(base, { dryRun: true });
  assert.equal(res.status, 202);

  const inputs = JSON.parse(calls[0].body).inputs;
  assert.deepEqual(inputs, { dry_run: true });
});

test("a refused dispatch is reported, not swallowed", async (t) => {
  const { base } = await serve(
    t,
    [{ match: "api.github.com", reply: { status: 422, body: "Actions has been disabled for this user." } }],
    { GH_REPO: "owner/ops", GH_TOKEN: "gho_x" }
  );

  const res = await post(base, {});
  const body = await res.json();

  assert.equal(res.status, 502);
  assert.equal(body.dispatched, false);
  assert.equal(body.status, 422);
  assert.match(body.detail, /Actions has been disabled/);
});

test("refuses to cycle the machine it is running on", async (t) => {
  const { base, calls } = await serve(t, [], {
    IB_MACHINE: "m_self",
    INSTABOX_API_KEY: "ibk_x",
    GH_REPO: "",
    GH_TOKEN: "",
  });

  const res = await post(base, {});
  const body = await res.json();

  assert.equal(res.status, 409);
  assert.match(body.error.message, /self-suspend/);
  // It did not try anyway.
  assert.equal(calls.length, 0);
});

test("cycles a different machine when no runner is configured", async (t) => {
  // The platform's state moves when suspend/start are called, exactly like the
  // real one: a read reports "running", then "suspended", then "running".
  const state = { value: "running", startedAt: "T0" };
  const { base, calls } = await serve(
    t,
    [
      {
        match: "/v1/machines/m_other/suspend",
        reply: { status: 202, body: { state: "queued" } },
        effect: () => (state.value = "suspended"),
      },
      {
        match: "/v1/machines/m_other/start",
        reply: { status: 202, body: { state: "queued" } },
        effect: () => {
          state.value = "running";
          state.startedAt = "T1";
        },
      },
      {
        match: "/v1/machines/m_other",
        reply: () => ({
          status: 200,
          body: { state: state.value, runStartedAt: state.startedAt, maxRunMinutes: 120 },
        }),
      },
    ],
    { IB_MACHINE: "m_self", GH_REPO: "", GH_TOKEN: "" }
  );

  const res = await post(base, { machine: "m_other", ibKey: "ibk_x" });
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.cycled, true);
  assert.equal(body.pausedState, "suspended");
  assert.equal(body.runStartedBefore, "T0");
  assert.equal(body.runStartedAfter, "T1");

  const urls = calls.map((c) => c.url);
  assert.ok(urls.some((u) => u.endsWith("/v1/machines/m_other/suspend")));
  assert.ok(urls.some((u) => u.endsWith("/v1/machines/m_other/start")));
  assert.ok(!urls.some((u) => u.includes("api.github.com")));
});

test("says what to configure when there is nothing to cycle with", async (t) => {
  const { base } = await serve(t, [], { GH_REPO: "", GH_TOKEN: "", IB_MACHINE: "", INSTABOX_API_KEY: "" });

  const res = await post(base, {});
  const body = await res.json();

  assert.equal(res.status, 400);
  assert.match(body.error.message, /GH_REPO/);
});
