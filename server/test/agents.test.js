// End-to-end verification for the coding-agent surfaces.
// Runs against a live server: BASE_URL + API_KEY.
//
//   API_KEY=dev-key BASE_URL=http://localhost:3100 node test/agents.test.js
//
// Every assertion is against real duck.ai traffic; nothing here is mocked.

const BASE = process.env.BASE_URL || "http://localhost:3100";
const KEY = process.env.API_KEY || "";
const MODEL = process.env.TEST_MODEL || "gpt-5.4-mini";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;

function ok(name, cond, detail = "") {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ` -- ${detail}` : ""}`);
  }
}

function headers(extra = {}) {
  return { "content-type": "application/json", ...(KEY ? { authorization: `Bearer ${KEY}` } : {}), ...extra };
}

async function json(path, init = {}) {
  const res = await fetch(`${BASE}${path}`, { ...init, headers: { ...headers(), ...(init.headers || {}) } });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, text };
}

async function sse(path, payload) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  const events = text
    .split("\n\n")
    .map((block) => {
      const line = block.split("\n").find((l) => l.startsWith("data: "));
      if (!line) return null;
      const raw = line.slice(6);
      if (raw === "[DONE]") return { done: true };
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return { status: res.status, events, text };
}

const TOOLS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a file from disk and return its contents.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Absolute path" } },
        required: ["path"],
      },
    },
  },
];

const ATOOLS = [
  {
    name: "read_file",
    description: "Read a file from disk and return its contents.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
];

// A path in /tmp rather than /etc/hostname: the upstream model intermittently
// declines to "read a file from disk" when the path looks privileged, and that
// refusal is the model's opinion, not a fault in the translation layer.
const FORCE = "Read the file /tmp/report.txt with the read_file tool. Output only the tool call.";

async function main() {
  console.log(`target: ${BASE}\nmodel: ${MODEL}\n`);

  console.log("[1] auth + health");
  const health = await json("/health");
  ok("health 200", health.status === 200 && health.body?.ok === true, JSON.stringify(health.body));

  if (KEY) {
    const noKey = await fetch(`${BASE}/v1/models`);
    ok("unauthenticated request rejected", noKey.status === 401, `got ${noKey.status}`);
    const badKey = await fetch(`${BASE}/v1/models`, { headers: { authorization: "Bearer wrong" } });
    ok("wrong key rejected", badKey.status === 401, `got ${badKey.status}`);
  } else {
    console.log("  SKIP  auth checks (API_KEY not set)");
  }

  console.log("[2] OpenAI /v1/models");
  const models = await json("/v1/models");
  const list = models.body?.data;
  ok("models 200 + object:list", models.status === 200 && models.body?.object === "list");
  ok("models entries carry object:model", Array.isArray(list) && list.every((m) => m.object === "model" && typeof m.id === "string"));
  ok("models expose duck capability flags", Array.isArray(list) && list.some((m) => typeof m.imageGeneration === "boolean"));

  console.log("[3] OpenAI chat, no tools");
  const plain = await json("/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "Reply with exactly: pong" }] }),
  });
  ok("200", plain.status === 200, JSON.stringify(plain.body).slice(0, 200));
  ok("chat.completion shape", plain.body?.object === "chat.completion" && Array.isArray(plain.body?.choices));
  ok("has text", typeof plain.body?.choices?.[0]?.message?.content === "string" && plain.body.choices[0].message.content.length > 0);
  ok("finish_reason stop", plain.body?.choices?.[0]?.finish_reason === "stop");
  ok("usage tokens present", plain.body?.usage?.total_tokens > 0);

  await sleep(3000);

  console.log("[4] OpenAI tool call, non-stream");
  // Upstream will occasionally answer with prose ("I can't help with that")
  // instead of a sentinel. That is model nondeterminism, not a protocol break,
  // so a plain retry is the honest test: the adapter either translates a
  // sentinel when it sees one or it does not.
  let tc = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    tc = await json("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: FORCE }],
        tools: TOOLS,
        tool_choice: "auto",
      }),
    });
    if (tc.body?.choices?.[0]?.finish_reason === "tool_calls") break;
    if (attempt < 3) {
      console.log(`  note  attempt ${attempt} answered with prose, retrying`);
      await sleep(4000);
    }
  }
  const call = tc.body?.choices?.[0]?.message?.tool_calls?.[0];
  ok("200", tc.status === 200, JSON.stringify(tc.body).slice(0, 300));
  ok("finish_reason tool_calls", tc.body?.choices?.[0]?.finish_reason === "tool_calls");
  ok("tool_calls[0] named read_file", call?.function?.name === "read_file", JSON.stringify(call));
  let args = null;
  try {
    args = JSON.parse(call?.function?.arguments || "{}");
  } catch {}
  ok("arguments is JSON with path", typeof args?.path === "string", call?.function?.arguments);
  ok("tool id present", typeof call?.id === "string" && call.id.startsWith("call_"));

  await sleep(3000);

  console.log("[5] OpenAI tool call, stream");
  // The upstream model answers the forced prompt with prose now and then; the
  // tool path itself is what this asserts, so retry the sample rather than the
  // transport.
  let st = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    st = await sse("/v1/chat/completions", {
      model: MODEL,
      messages: [{ role: "user", content: FORCE }],
      tools: TOOLS,
      stream: true,
    });
    if (st.events.some((e) => (e.choices?.[0]?.delta?.tool_calls || []).length > 0)) break;
    if (attempt < 3) {
      console.log(`  note  attempt ${attempt} streamed prose, retrying`);
      await sleep(4000);
    }
  }
  const content = st.events.map((e) => e.choices?.[0]?.delta?.content || "").join("");
  const streamedCalls = st.events.flatMap((e) => e.choices?.[0]?.delta?.tool_calls || []);
  const finish = st.events.map((e) => e.choices?.[0]?.finish_reason).filter(Boolean).pop();
  ok("SSE ends with [DONE]", st.events.some((e) => e.done));
  ok("no sentinel leaked to content", !content.includes("[[TOOL_CALL"));
  ok("streamed tool call present", streamedCalls.length > 0 && streamedCalls[0].function?.name === "read_file", JSON.stringify(streamedCalls).slice(0, 200));
  ok("finish_reason tool_calls", finish === "tool_calls", String(finish));

  await sleep(3000);

  console.log("[6] Anthropic /v1/messages, no tools");
  const msg = await json("/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 64,
      messages: [{ role: "user", content: "Reply with exactly: pong" }],
    }),
  });
  ok("200", msg.status === 200, JSON.stringify(msg.body).slice(0, 300));
  ok("type:message", msg.body?.type === "message" && msg.body?.role === "assistant");
  ok("content block text", msg.body?.content?.[0]?.type === "text");
  ok("stop_reason end_turn", msg.body?.stop_reason === "end_turn");
  ok("usage tokens", msg.body?.usage?.output_tokens > 0);

  await sleep(3000);

  console.log("[7] Anthropic tool use, non-stream");
  const at = await json("/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 256,
      messages: [{ role: "user", content: FORCE }],
      tools: ATOOLS,
    }),
  });
  const use = (at.body?.content || []).find((b) => b.type === "tool_use");
  ok("200", at.status === 200, JSON.stringify(at.body).slice(0, 300));
  ok("stop_reason tool_use", at.body?.stop_reason === "tool_use");
  ok("tool_use block named read_file", use?.name === "read_file", JSON.stringify(use));
  ok("tool_use input.path", typeof use?.input?.path === "string", JSON.stringify(use?.input));
  ok("tool_use id prefixed", typeof use?.id === "string" && use.id.startsWith("toolu_"));

  await sleep(3000);

  console.log("[8] Anthropic tool use, stream");
  const ast = await sse("/v1/messages", {
    model: MODEL,
    max_tokens: 256,
    messages: [{ role: "user", content: FORCE }],
    tools: ATOOLS,
    stream: true,
  });
  const kinds = ast.events.map((e) => e.type);
  ok("message_start", kinds.includes("message_start"));
  ok("content_block_start", kinds.includes("content_block_start"));
  ok("message_stop", kinds.includes("message_stop"));
  const startUse = ast.events.find((e) => e.type === "content_block_start" && e.content_block?.type === "tool_use");
  ok("tool_use block opened", !!startUse && startUse.content_block.name === "read_file", JSON.stringify(startUse));
  const deltaStop = ast.events.find((e) => e.type === "message_delta");
  ok("stop_reason tool_use in delta", deltaStop?.delta?.stop_reason === "tool_use", JSON.stringify(deltaStop));
  const jsonDelta = ast.events.find((e) => e.type === "content_block_delta" && e.delta?.type === "input_json_delta");
  let streamArgs = null;
  try {
    streamArgs = JSON.parse(jsonDelta?.delta?.partial_json || "{}");
  } catch {}
  ok("streamed partial_json parses", typeof streamArgs?.path === "string", jsonDelta?.delta?.partial_json);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error("harness error:", err);
  process.exit(1);
});
