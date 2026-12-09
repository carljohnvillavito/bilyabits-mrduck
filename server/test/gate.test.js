// Regression tests for upstream gate handling in DuckClient.stream.
//
// The bug: 418 ERR_CHALLENGE was read as "the proof expired", so the client
// re-solved the challenge immediately, on the same sockets, inside the penalty
// window — every attempt failed and the CLI surfaced a raw JSON blob. A gated
// request must wait, drop the pool, then re-handshake.
//
// Run: node --test test/gate.test.js

const test = require("node:test");
const assert = require("node:assert");
const { DuckClient, DuckError, GATE } = require("../src/duckClient");

// Keep the schedule real-shaped but fast.
GATE.base[418] = 5;
GATE.base[429] = 5;
GATE.max = 20;

function gateBody(status = 418, type = "ERR_CHALLENGE") {
  return JSON.stringify({ action: "error", status, type, overrideCode: "d78d", cd: {} });
}

function response(statusCode, body = "", lines = []) {
  const chunks = body ? [body] : lines;
  return {
    statusCode,
    headers: {},
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield Buffer.from(chunk + "\n");
    },
  };
}

const SSE_OK = [
  'data: {"action":"success","message":"hel"}',
  'data: {"action":"success","message":"lo"}',
  "data: [DONE]",
];

function harness(script) {
  const events = [];
  const client = new DuckClient();
  client._request = async () => {
    events.push("post");
    return script.shift();
  };
  // Cache-aware stand-in for the real handshake, so the retry policy (reuse the
  // proof, mint only every second gate) is what the test actually exercises.
  client._getProof = async (force = false) => {
    const age = Date.now() - client._proofAt;
    if (client._proof && (!force || age < client._mintFloor)) return client._proof;
    events.push("mint");
    client._proof = "proof";
    client._proofAt = Date.now();
    return client._proof;
  };
  const close = client.close.bind(client);
  client.close = () => {
    events.push("reset");
    close();
  };
  client._getAgent = () => ({});
  return { client, events };
}

async function collect(client) {
  let out = "";
  for await (const chunk of client.stream("m", [{ role: "user", content: "hi" }], {})) out += chunk;
  return out;
}

test("recovers after a gate", async () => {
  const { client } = harness([response(418, gateBody()), response(200, "", SSE_OK)]);
  assert.strictEqual(await collect(client), "hello");
});

test("reuses the proof on new sockets before minting", async () => {
  const { client, events } = harness([response(418, gateBody()), response(200, "", SSE_OK)]);
  await collect(client);
  assert.deepStrictEqual(events, ["mint", "post", "reset", "post"]);
});

test("mints after the second gate", async () => {
  const { client, events } = harness([
    response(418, gateBody()),
    response(418, gateBody()),
    response(200, "", SSE_OK),
  ]);
  assert.strictEqual(await collect(client), "hello");
  assert.strictEqual(events.filter((e) => e === "mint").length, 2);
});

test("waits out a 429 as well", async () => {
  const { client, events } = harness([response(429, gateBody(429, "ERR_RATE_LIMIT")), response(200, "", SSE_OK)]);
  assert.strictEqual(await collect(client), "hello");
  assert.strictEqual(events.filter((e) => e === "reset").length, 1);
});

test("input errors fail fast, no retry", async () => {
  const { client, events } = harness([response(400, gateBody(400, "ERR_BAD_REQUEST"))]);
  await assert.rejects(() => collect(client), (err) => {
    assert.ok(err instanceof DuckError);
    assert.strictEqual(err.permanent, true);
    return true;
  });
  assert.deepStrictEqual(events, ["mint", "post"]);
});

test("gated model 404 fails fast", async () => {
  const { client } = harness([response(404, "not found")]);
  await assert.rejects(() => collect(client), /chat 404/);
});
