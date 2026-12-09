// Anthropic Messages API surface (/v1/messages) so Claude Code and anything
// built on @anthropic-ai/sdk can use duck.ai. Same sentinel tool protocol as
// the OpenAI surface, translated to Anthropic's content-block wire format.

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
  promptBudget,
  MAX_SYSTEM_CHARS,
  contentChars,
  trimSystem,
  fitMessages,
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

function messageId() {
  return `msg_${crypto.randomBytes(12).toString("hex")}`;
}

function anthropicError(res, status, message, type = "api_error") {
  res.status(status).json({ type: "error", error: { type, message } });
}

/**
 * Assemble the system text under the upstream character ceiling. The tool
 * prompt and the conversation are charged first; whatever room is left goes to
 * the agent's own system prompt, which is trimmed from the end if needed.
 */
function buildSystem(system, tools, messages) {
  const toolPrompt = buildToolPrompt(tools, "anthropic");
  const conversation = contentChars(messages);
  const room = Math.min(
    MAX_SYSTEM_CHARS,
    Math.max(1200, promptBudget() - conversation - toolPrompt.length),
  );
  const text = system ? flattenContent(system) : "";
  const trimmed = trimSystem(text, room);
  if (trimmed.length !== text.length) {
    console.log(`[prompt] system ${text.length} -> ${trimmed.length} chars (budget ${promptBudget()})`);
  }
  return { system: trimmed, toolPrompt };
}

function mountAnthropic(app, client) {
  app.post("/v1/messages", async (req, res) => {
    const body = req.body || {};
    const model = resolveModel(body.model);
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const stream = body.stream === true;

    const rawMessages = Array.isArray(body.messages) ? body.messages : [];
    const messages = tools.length ? injectToolDirective(rawMessages, tools) : rawMessages;
    const { system, toolPrompt } = buildSystem(body.system, tools, messages);
    let duckMessages = toDuckMessages(
      system ? [{ role: "system", content: system }, ...messages] : messages,
      "anthropic",
    );
    // The catalog rides at the end of the last turn, not in the system block:
    // when the context has to be trimmed, the protocol must survive the cut.
    if (toolPrompt && duckMessages.length) {
      const last = duckMessages[duckMessages.length - 1];
      last.content = `${last.content}\n\n${toolPrompt}`;
    }
    duckMessages = fitMessages(duckMessages);

    const opts = { webSearch: false, imageGeneration: false, canUseTools: false };
    const id = messageId();
    const promptText = duckMessages.map((m) => m.content).join("\n");

    if (!stream) {
      try {
        const text = await client.chat(model, duckMessages, opts);
        const parsed = parseToolCalls(text);
        const content = [];
        if (parsed.content) content.push({ type: "text", text: parsed.content });
        for (const tc of parsed.toolCalls) {
          let input = {};
          try {
            input = JSON.parse(tc.arguments);
          } catch {
            input = { _raw: tc.arguments };
          }
          content.push({ type: "tool_use", id: `toolu_${crypto.randomBytes(12).toString("hex")}`, name: tc.name, input });
        }
        if (!content.length) content.push({ type: "text", text: "" });
        return res.json({
          id,
          type: "message",
          role: "assistant",
          model,
          content,
          stop_reason: parsed.toolCalls.length ? "tool_use" : "end_turn",
          stop_sequence: null,
          usage: {
            input_tokens: estimateTokens(promptText),
            output_tokens: estimateTokens(text),
          },
        });
      } catch (err) {
        const status = err instanceof DuckError && err.status ? err.status : 502;
        return anthropicError(res, status, err.message);
      }
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    if (res.flushHeaders) res.flushHeaders();

    let gone = false;
    res.on("close", () => {
      gone = true;
    });

    const send = (event, payload) => {
      if (gone || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    // Upstream gates can stall the first token for a minute or more; SSE
    // comments keep the socket alive without confusing an SSE parser.
    const keepalive = setInterval(() => {
      if (gone || res.writableEnded) return;
      res.write(": keepalive\n\n");
    }, 10000);

    send("message_start", {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: estimateTokens(promptText), output_tokens: 0 },
      },
    });

    const filter = new SentinelFilter();
    const full = [];
    let blockIndex = 0;
    let textOpen = false;
    let textChars = 0;

    const openText = () => {
      if (textOpen) return;
      textOpen = true;
      send("content_block_start", {
        type: "content_block_start",
        index: blockIndex,
        content_block: { type: "text", text: "" },
      });
    };
    const closeText = () => {
      if (!textOpen) return;
      send("content_block_stop", { type: "content_block_stop", index: blockIndex });
      blockIndex += 1;
      textOpen = false;
    };

    try {
      for await (const piece of client.stream(model, duckMessages, opts)) {
        if (gone || res.writableEnded) break;
        full.push(piece);
        const safe = filter.push(piece);
        if (safe) {
          openText();
          textChars += safe.length;
          send("content_block_delta", {
            type: "content_block_delta",
            index: blockIndex,
            delta: { type: "text_delta", text: safe },
          });
        }
      }
      if (!filter.locked) {
        const tail = filter.flush();
        if (tail) {
          openText();
          textChars += tail.length;
          send("content_block_delta", {
            type: "content_block_delta",
            index: blockIndex,
            delta: { type: "text_delta", text: tail },
          });
        }
      }
      const text = full.join("");
      const parsed = parseToolCalls(text);
      closeText();

      let stopReason = "end_turn";
      if (parsed.toolCalls.length) {
        stopReason = "tool_use";
        for (const tc of parsed.toolCalls) {
          const toolId = `toolu_${crypto.randomBytes(12).toString("hex")}`;
          send("content_block_start", {
            type: "content_block_start",
            index: blockIndex,
            content_block: { type: "tool_use", id: toolId, name: tc.name, input: {} },
          });
          send("content_block_delta", {
            type: "content_block_delta",
            index: blockIndex,
            delta: { type: "input_json_delta", partial_json: tc.arguments },
          });
          send("content_block_stop", { type: "content_block_stop", index: blockIndex });
          blockIndex += 1;
        }
      }

      send("message_delta", {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: estimateTokens(text) },
      });
      send("message_stop", { type: "message_stop" });
    } catch (err) {
      send("error", { type: "error", error: { type: "api_error", message: err.message } });
    } finally {
      clearInterval(keepalive);
      if (!res.writableEnded) res.end();
    }
  });

  // Anthropic SDKs call /v1/models to validate a key/provider.
  app.get("/v1/models", async (_req, res) => {
    try {
      const models = await client.models();
      res.json({
        data: models.map((m) => ({ id: m.id, type: "model", display_name: m.name || m.id })),
        has_more: false,
      });
    } catch (err) {
      anthropicError(res, err.status || 502, err.message);
    }
  });

  // Claude Code calls this before long turns to plan its context budget.
  app.post("/v1/messages/count_tokens", (req, res) => {
    const body = req.body || {};
    const chunks = [];
    if (body.system) chunks.push(flattenContent(body.system));
    for (const m of body.messages || []) chunks.push(flattenContent(m && m.content));
    if (Array.isArray(body.tools)) chunks.push(JSON.stringify(body.tools));
    res.json({ input_tokens: estimateTokens(chunks.join("\n")) });
  });
}

module.exports = { mountAnthropic };
