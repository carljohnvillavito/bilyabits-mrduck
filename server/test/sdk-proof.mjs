// Wire-compatibility proof: drive the server with the real vendor SDKs.
// This is what opencode / Claude Code / Codex actually use under the hood.
//
//   BASE_URL=http://127.0.0.1:3104 API_KEY=dev-key node sdk-proof.mjs

import assert from "node:assert/strict";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";

const BASE = process.env.BASE_URL || "http://127.0.0.1:3104";
const KEY = process.env.API_KEY || "dev-key";
const MODEL = process.env.TEST_MODEL || "gpt-5.4-mini";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const readTool = {
  type: "function",
  function: {
    name: "read_file",
    description: "Read a file from disk.",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
};

console.log(`BASE=${BASE}\n`);

// ---------------------------------------------------------------- OpenAI SDK
const openai = new OpenAI({ baseURL: `${BASE}/v1`, apiKey: KEY });

console.log("[openai sdk] models.list");
const models = await openai.models.list();
assert.ok(models.data.length > 0, "model list empty");
assert.ok(models.data.every((m) => m.id), "model ids missing");
console.log(`  ${models.data.length} models, first=${models.data[0].id}`);

await sleep(2500);
console.log("[openai sdk] streaming chat with tools");
const messages = [{ role: "user", content: "Use the read_file tool to read /etc/hostname." }];
const stream = await openai.chat.completions.create({
  model: MODEL,
  messages,
  tools: [readTool],
  stream: true,
});
let text = "";
const calls = [];
for await (const chunk of stream) {
  const d = chunk.choices?.[0]?.delta;
  if (d?.content) text += d.content;
  for (const tc of d?.tool_calls || []) {
    const i = tc.index ?? 0;
    calls[i] ||= { id: "", name: "", args: "" };
    if (tc.id) calls[i].id = tc.id;
    if (tc.function?.name) calls[i].name += tc.function.name;
    if (tc.function?.arguments) calls[i].args += tc.function.arguments;
  }
}
assert.ok(!text.includes("[[CMD"), "sentinel leaked");
assert.ok(calls.length === 1, `expected 1 tool call, got ${calls.length}: ${JSON.stringify(calls)}`);
assert.equal(calls[0].name, "read_file");
assert.equal(JSON.parse(calls[0].args).path, "/etc/hostname");
console.log(`  tool_call ${calls[0].id} ${calls[0].name}${calls[0].args}`);

await sleep(2500);
console.log("[openai sdk] tool result round trip");
const followup = await openai.chat.completions.create({
  model: MODEL,
  messages: [
    ...messages,
    { role: "assistant", content: null, tool_calls: [{ id: calls[0].id, type: "function", function: { name: calls[0].name, arguments: calls[0].args } }] },
    { role: "tool", tool_call_id: calls[0].id, content: "localhost" },
    { role: "user", content: "What was in the file? Answer in one short sentence." },
  ],
});
const answer = followup.choices[0].message.content;
assert.ok(answer && answer.toLowerCase().includes("localhost"), `unexpected answer: ${answer}`);
assert.equal(followup.choices[0].finish_reason, "stop");
console.log(`  answer: ${answer}`);

// ------------------------------------------------------------- Anthropic SDK
const anthropic = new Anthropic({ baseURL: BASE, apiKey: KEY });

await sleep(2500);
console.log("[anthropic sdk] messages.create with tools");
const msg = await anthropic.messages.create({
  model: MODEL,
  max_tokens: 256,
  messages: [{ role: "user", content: "Use the read_file tool to read /etc/hostname." }],
  tools: [{ name: "read_file", description: "Read a file.", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }],
});
const use = msg.content.find((b) => b.type === "tool_use");
assert.ok(use, `no tool_use block: ${JSON.stringify(msg.content)}`);
assert.equal(msg.stop_reason, "tool_use");
assert.equal(use.name, "read_file");
assert.equal(use.input.path, "/etc/hostname");
console.log(`  tool_use ${use.id} ${use.name} ${JSON.stringify(use.input)}`);

await sleep(2500);
console.log("[anthropic sdk] tool_result round trip, streaming");
const stream2 = anthropic.messages.stream({
  model: MODEL,
  max_tokens: 256,
  messages: [
    { role: "user", content: "Use the read_file tool to read /etc/hostname." },
    { role: "assistant", content: [{ type: "tool_use", id: use.id, name: use.name, input: use.input }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: "localhost" }] },
  ],
});
let final = null;
stream2.on("text", () => {});
final = await stream2.finalMessage();
const answer2 = final.content.filter((b) => b.type === "text").map((b) => b.text).join("");
assert.ok(answer2 && answer2.toLowerCase().includes("localhost"), `unexpected answer: ${answer2}`);
console.log(`  answer: ${answer2}`);
console.log(`  stop_reason: ${final.stop_reason}`);

console.log("\nSDK PROOF OK: both vendor SDKs drove duck.ai through the adapter.");
