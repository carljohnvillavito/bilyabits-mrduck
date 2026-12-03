// End-to-end proof that Claude Code can drive this server, with the upstream
// replaced by a deterministic fake. The point is to exercise the parts Claude
// Code actually depends on: /v1/messages with a system block and 12 tools,
// SSE content blocks, tool_use parsing, and the tool_result round trip.
//
// The fake answers turn one with a sentinel Read call and turn two with the
// tool result it received, so a passing run proves the loop closed.
//
// Run: node test/claude-code.test.js
const assert = require("assert");
const fs = require("fs");
const { spawn } = require("child_process");
const { createApp } = require("../src/app");

const PORT = 4399;
const KEY = "sk-claude-code-test";

// Android has no /etc/hostname, so the test owns its fixture: a random token in
// a real file, which only reaches the answer if the tool round trip works.
// Claude Code's Read tool only reads inside the session's working directory,
// so the fixture lives next to the test and is removed afterwards.
const FIXTURE = require("path").resolve(process.cwd(), "claude-fixture.txt");
const TOKEN = `fixture-${Math.random().toString(36).slice(2, 10)}`;
fs.writeFileSync(FIXTURE, `${TOKEN}\n`);
process.on("exit", () => {
  try {
    fs.unlinkSync(FIXTURE);
  } catch {
    /* already gone */
  }
});

// Minimal stand-in for DuckClient: same two methods the server calls.
class FakeDuck {
  constructor() {
    this.turns = [];
    this.toolResultsSeen = [];
  }

  async models() {
    return [
      { id: "gpt-5.4-mini", name: "GPT-5.4 Mini", provider: "openai" },
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", provider: "anthropic" },
    ];
  }

  async *stream(_model, messages) {
    const transcript = messages.map((m) => String(m.content || "")).join("\n");
    this.turns.push(transcript);
    const toolResult = transcript.match(/\[tool result [^\]]*\]\n([\s\S]*?)$/);
    let text;
    if (/\[tool result/.test(transcript)) {
      this.toolResultsSeen.push(toolResult ? toolResult[1].trim() : "");
      text = `The value is ${TOKEN}.`;
    } else {
      text = `[[CMD: {"name":"Read","arguments":{"file_path":"${FIXTURE}"}}]]`;
    }
    // Deliver in small pieces so the SSE path is exercised, not one big chunk.
    for (let i = 0; i < text.length; i += 24) yield text.slice(i, i + 24);
  }

  async chat(model, messages, options) {
    let out = "";
    for await (const piece of this.stream(model, messages, options)) out += piece;
    return out;
  }

  close() {}
}

const fake = new FakeDuck();
const app = createApp({ client: fake });
const server = app.listen(PORT, "127.0.0.1", async () => {
  const settings = JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORT}`,
      ANTHROPIC_AUTH_TOKEN: KEY,
      ANTHROPIC_MODEL: "claude-sonnet-4-5",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-sonnet-4-5",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-5",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-sonnet-4-5",
    },
  });

  console.log("fixture:", FIXTURE, "exists:", fs.existsSync(FIXTURE), "cwd:", process.cwd());

  const child = spawn(
    "claude",
    [
      "-p",
      `Read ${FIXTURE} with the Read tool and reply with its contents.`,
      "--allowedTools",
      "Read",
      "--settings",
      settings,
      "--output-format",
      "text",
    ],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } },
  );

  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));

  const timer = setTimeout(() => child.kill("SIGKILL"), 120000);

  child.on("close", (code) => {
    clearTimeout(timer);
    try {
      console.log("--- claude stdout ---");
      console.log(out.trim().slice(0, 1200) || "(empty)");
      if (err.trim()) {
        console.log("--- claude stderr ---");
        console.log(err.trim().slice(0, 600));
      }
      console.log("--- fake upstream ---");
      console.log("requests:", fake.turns.length);
      console.log("tool results received:", JSON.stringify(fake.toolResultsSeen.slice(0, 2)));

      assert.strictEqual(code, 0, `claude exited with ${code}`);
      assert.ok(fake.turns.length >= 2, "expected a tool_result follow-up turn");
      assert.ok(
        fake.toolResultsSeen.some((t) => t.includes(TOKEN)),
        "the tool result did not carry the fixture token",
      );
      assert.ok(
        out.includes(TOKEN),
        "claude's answer did not include the fixture token",
      );
      console.log("\nCLAUDE CODE LOOP OK");
      server.close(() => process.exit(0));
    } catch (e) {
      console.log("\nFAILED:", e.message);
      server.close(() => process.exit(1));
    }
  });
});
