// OpenAI-compatible surface (/v1/chat/completions) so coding agents can use
// duck.ai as a provider. Tool calling is emulated via toolBridge's sentinel
// protocol; the wire format is genuine OpenAI.

const crypto = require("crypto");
const { DuckError } = require("./duckClient");
const {
  buildToolPrompt,
  toDuckMessages,
  parseToolCalls,
  SentinelFilter,
  estimateTokens,
  flattenContent,
  injectToolDirective,
} = require("./toolBridge");

const KNOWN_MODELS = new Set([
  "gpt-6-luna",
  "gpt-5.4-mini",
  "claude-haiku-5-5",
  "mistral-small-2603",
  "tinfoil/gpt-oss-120b",
  "tinfoil/gemma4-31b",
]);

function resolveModel(requested) {
  if (typeof requested === "string" && KNOWN_MODELS.has(requested)) return requested;
  const id = String(requested || "").toLowerCase();
  if (id.startsWith("claude")) return "claude-haiku-5-5";
  if (id.includes("mistral")) return "mistral-small-2603";
  return "gpt-5.4-mini";
}

function completionId() {
  return `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
}

/** Merge a tool prompt into the message list as a leading system message. */
function withToolSystem(messages, tools) {
  const prompt = buildToolPrompt(tools, "openai");
  if (!prompt) return messages;
  return [{ role: "system", content: prompt }, ...(messages || [])];
}

function openaiError(res, status, message, type = "upstream_error") {
  res.status(status).json({ error: { message, type } });
}

function mountOpenAI(app, client) {
  app.post("/v1/chat/completions", async (req, res) => {
    const body = req.body || {};
    const model = resolveModel(body.model);
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const toolChoice = body.tool_choice;
    const stream = body.stream === true;

    const useTools = tools.length > 0 && toolChoice !== "none";
    const baseMessages = useTools ? injectToolDirective(body.messages, tools) : body.messages || [];
    const messages = useTools ? withToolSystem(baseMessages, tools) : baseMessages;
    const duckMessages = toDuckMessages(messages, "openai");

    const opts = {
      webSearch: body.duck_web_search === true,
      imageGeneration: false,
      canUseTools: false,
    };

    const id = completionId();
    const created = Math.floor(Date.now() / 1000);
    const promptText = duckMessages.map((m) => m.content).join("\n");

    if (!stream) {
      try {
        const text = await client.chat(model, duckMessages, opts);
        const parsed = parseToolCalls(text);
        const message = { role: "assistant", content: parsed.content || null };
        let finish = "stop";
        if (parsed.toolCalls.length) {
          finish = "tool_calls";
          message.tool_calls = parsed.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.arguments },
          }));
          if (!parsed.content) message.content = null;
        }
        return res.json({
          id,
          object: "chat.completion",
          created,
          model,
          choices: [{ index: 0, message, finish_reason: finish }],
          usage: {
            prompt_tokens: estimateTokens(promptText),
            completion_tokens: estimateTokens(text),
            total_tokens: estimateTokens(promptText) + estimateTokens(text),
          },
        });
      } catch (err) {
        const status = err instanceof DuckError && err.status ? err.status : 502;
        return openaiError(res, status, err.message);
      }
    }

    // Streaming: real OpenAI SSE chunks.
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    if (res.flushHeaders) res.flushHeaders();

    let gone = false;
    res.on("close", () => {
      gone = true;
    });

    const send = (payload) => {
      if (gone || res.writableEnded) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    const chunk = (delta, finish = null) =>
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });

    chunk({ role: "assistant" });

    const filter = new SentinelFilter();
    let full = "";
    try {
      for await (const piece of client.stream(model, duckMessages, opts)) {
        if (gone || res.writableEnded) break;
        full += piece;
        const safe = filter.push(piece);
        if (safe) chunk({ content: safe });
      }
      if (!filter.locked) {
        const tail = filter.flush();
        if (tail) chunk({ content: tail });
      }
      const parsed = parseToolCalls(full);
      if (parsed.toolCalls.length) {
        parsed.toolCalls.forEach((tc, i) => {
          chunk({
            tool_calls: [
              {
                index: i,
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: tc.arguments },
              },
            ],
          });
        });
        chunk({}, "tool_calls");
      } else {
        chunk({}, "stop");
      }
      if (!gone && !res.writableEnded) res.write("data: [DONE]\n\n");
    } catch (err) {
      if (!gone && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: { message: err.message, type: "upstream_error" } })}\n\n`);
        res.write("data: [DONE]\n\n");
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  });

  // Anthropic clients sometimes probe /v1/models differently; keep a cheap alias.
  app.get("/v1/chat/models", async (_req, res) => {
    try {
      const models = await client.models();
      res.json({ object: "list", data: models.map((m) => ({ id: m.id, object: "model", owned_by: m.provider || "duck.ai" })) });
    } catch (err) {
      openaiError(res, err.status || 502, err.message);
    }
  });
}

module.exports = { mountOpenAI, resolveModel };
