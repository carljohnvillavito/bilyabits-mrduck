// Bridges duck.ai's plain-text models to the tool-calling protocols that
// coding agents (opencode, Claude Code, Codex, Cline) actually speak.
//
// duck.ai has no native function calling, so we inject a strict sentinel
// protocol into the prompt and parse it back out. The sentinel is deliberately
// unlikely to appear in normal prose:
//
//   [[TOOL_CALL: {"name":"read","arguments":{"path":"a.ts"}}]]
//
// Everything here is pure: no I/O, no globals, easy to unit-test.

const crypto = require("crypto");

const SENTINEL_OPEN = "[[CMD:";
const SENTINEL_CLOSE = "]]";
// Legacy prefix kept so older clients/transcripts still parse.
const LEGACY_OPEN = "[[TOOL_CALL:";
const PREFIXES = [SENTINEL_OPEN, LEGACY_OPEN];
const HOLD = Math.max(...PREFIXES.map((p) => p.length)) - 1;


// duck.ai rejects oversized inputs with ERR_INPUT_LIMIT, and it does so only
// after the whole body is uploaded - so an unbounded tool catalog turns into a
// long hang instead of a clear error. Agents like Claude Code ship 12 tools
// with multi-kilobyte descriptions; the compact form keeps the shape the model
// needs (name, argument names, argument types, enums) and drops the prose.
const TOOL_CATALOG_MAX_CHARS = Number(process.env.TOOL_CATALOG_MAX_CHARS || 12000);

function firstSentence(text, max = 160) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const end = flat.search(/[.!?](\s|$)/);
  const sentence = end === -1 ? flat : flat.slice(0, end + 1);
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}

function compactSchema(schema) {
  const src = schema && typeof schema === "object" ? schema : {};
  const out = { type: src.type || "object" };
  const props = src.properties && typeof src.properties === "object" ? src.properties : {};
  const reduced = {};
  for (const [name, prop] of Object.entries(props)) {
    if (!prop || typeof prop !== "object") {
      reduced[name] = prop;
      continue;
    }
    const entry = { type: prop.type || "string" };
    if (Array.isArray(prop.enum)) entry.enum = prop.enum.slice(0, 12);
    if (prop.items && typeof prop.items === "object" && prop.items.type) {
      entry.items = { type: prop.items.type };
    }
    reduced[name] = entry;
  }
  if (Object.keys(reduced).length) out.properties = reduced;
  if (Array.isArray(src.required) && src.required.length) out.required = src.required;
  return out;
}


// Upstream rejects prompts above ~19,000 characters with ERR_INPUT_LIMIT, and
// the ceiling is not a flat character count: it tracks how token-dense the text
// is. Measured on the real Claude Code payload, 18,715 chars passes and 19,000
// fails; on synthetic filler ('a' runs, plain prose) 19,521 chars passes. The
// dense case is the one that matters, so the budget is set below it and the
// system text is trimmed to whatever room the conversation leaves. Tools and the
// sentinel directive are never trimmed - they are the protocol.
const MAX_PROMPT_CHARS = Number(process.env.DUCK_MAX_PROMPT_CHARS || 18000);
// Cap the system share so the conversation always keeps room; the system text
// is charged after the tool catalog and the turns.
const MAX_SYSTEM_CHARS = Number(process.env.DUCK_MAX_SYSTEM_CHARS || 5000);
const SYSTEM_TRIM_MARK = "\n\n[...system prompt truncated to fit the upstream context limit...]";
const CONTEXT_TRIM_MARK = "\n\n[...middle of the context truncated to fit the upstream limit...]\n\n";

function promptBudget() {
  return MAX_PROMPT_CHARS;
}

/** Character cost of a message list once flattened to duck's shape. */
function contentChars(messages) {
  let total = 0;
  for (const m of messages || []) total += flattenContent(m && m.content).length;
  return total;
}

/**
 * Trim a system prompt to `room` characters, keeping the head (agent identity
 * and behavioural rules) and marking the cut so the model is not confused by a
 * sentence that stops mid-word.
 */
function trimSystem(system, room) {
  const text = String(system || "");
  if (text.length <= room) return text;
  const keep = Math.max(0, room - SYSTEM_TRIM_MARK.length);
  return text.slice(0, keep) + SYSTEM_TRIM_MARK;
}

/** Last-resort guard: drop the oldest turns so the request fits the ceiling. */
function fitMessages(messages, budget = MAX_PROMPT_CHARS) {
  const out = (messages || []).map((m) => ({ ...m }));
  const size = (m) => String(m && m.content ? m.content : "").length;
  const total = () => out.reduce((n, m) => n + size(m), 0);

  // Drop the oldest turns first: a coding agent's newest turn is the task.
  while (out.length > 1 && total() > budget) out.shift();

  if (total() > budget && out.length) {
    const last = out[out.length - 1];
    const text = String(last.content || "");
    const keep = Math.max(800, budget - CONTEXT_TRIM_MARK.length);
    // Agents front-load environment boilerplate and put the actual request at
    // the end, so a tail-heavy slice keeps the instruction and the newest
    // context while dropping the middle.
    const head = Math.min(1500, Math.floor(keep * 0.15));
    const tail = Math.max(0, keep - head);
    last.content = `${text.slice(0, head)}${CONTEXT_TRIM_MARK}${text.slice(-tail)}`;
    console.log(`[prompt] conversation trimmed ${text.length} -> ${last.content.length} chars`);
  }
  return out;
}

/**
 * Render a tool catalog + protocol rules as a system preamble.
 * @param {Array<{name:string,description?:string,parameters?:object,input_schema?:object}>} tools
 * @param {"openai"|"anthropic"} flavor
 */
function buildToolPrompt(tools, flavor = "openai") {
  if (!Array.isArray(tools) || tools.length === 0) return "";
  let catalog = tools
    .filter((t) => t && typeof t.name === "string")
    .map((t) => ({
      name: t.name,
      description: t.description || "",
      parameters: t.parameters || t.input_schema || { type: "object", properties: {} },
    }));

  if (JSON.stringify(catalog).length > TOOL_CATALOG_MAX_CHARS) {
    catalog = catalog.map((t) => ({
      name: t.name,
      description: firstSentence(t.description, 120),
      parameters: compactSchema(t.parameters),
    }));
  }

  return [
    "You are the command generator inside an autonomous coding agent.",
    "You do not execute commands yourself; the runtime executes every command you emit.",
    "To emit a command, output exactly one line and nothing else on that line:",
    `${SENTINEL_OPEN} {"name":"<command_name>","arguments":{...}}}${SENTINEL_CLOSE}`,
    "Protocol rules:",
    "- `arguments` MUST be a JSON object matching the command's `parameters` schema.",
    "- Emit one such line per command to run several commands.",
    "- Never wrap the line in code fences or quotes.",
    "- Do not explain the call; the sentinel line IS the call.",
    '- When the user says "use a tool" or "call a tool", emit the matching command line.',
    "- Never reply that you cannot use tools; emitting the command line is how you use them.",
    "- If no command is needed, answer normally in plain text.",
    "",
    "Available commands (JSON):",
    JSON.stringify(catalog, null, 0),
  ].join("\n");
}

/** Build a concrete, tool-aware trailer for the final user turn. */
function toolDirective(tools) {
  const entries = (tools || [])
    .map((t) => t && (t.function || t))
    .filter((fn) => fn && typeof fn.name === "string" && fn.name)
    .map((fn) => {
      const schema = fn.parameters || fn.input_schema || {};
      return { name: fn.name, props: Object.keys(schema.properties || {}) };
    });
  const sig = entries.map((e) => `${e.name}(${e.props.join(", ")})`).join(", ");
  const first = entries[0];
  let example = '[[CMD: {"name":"<name>","arguments":{...}}]]';
  if (first) {
    const args = {};
    for (const p of first.props) args[p] = `<${p}>`;
    example = `[[CMD: ${JSON.stringify({ name: first.name, arguments: args })}]]`;
  }
  return [
    "",
    "[agent-runtime] You are the command generator; the runtime executes commands for you.",
    sig ? `Available commands: ${sig}.` : "Available commands: see the catalog above.",
    `To run one, reply with exactly one line in this form: ${example}`,
    "Emit one line per command. Never reply that you cannot use tools; emitting the command line is how you use them.",
  ].join("\n");
}

/**
 * Reinforce the protocol on the final user turn. Models weight the last user
 * message most heavily, and without a concrete example here they answer
 * "I can't use tools" even when the system preamble explains the format.
 */
function injectToolDirective(messages, tools) {
  const text = toolDirective(tools);
  const copy = (messages || []).map((m) => ({ ...m }));
  for (let i = copy.length - 1; i >= 0; i--) {
    if (copy[i] && copy[i].role === "user") {
      copy[i].content = appendText(copy[i].content, text);
      return copy;
    }
  }
  copy.push({ role: "user", content: text.trim() });
  return copy;
}

/** Append text to a content string or OpenAI/Anthropic block array. */
function appendText(content, text) {
  if (Array.isArray(content)) return [...content, { type: "text", text }];
  return `${content || ""}${text}`;
}

/** Flatten OpenAI/Anthropic content (string or block array) to plain text. */
function flattenContent(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(flattenContent).filter(Boolean).join("\n");
  }
  if (typeof content === "object") {
    // Single content blocks reach here too: a bare {type:"text",text} used to
    // stringify to "[object Object]" and silently drop the tool result.
    if (typeof content.text === "string") return content.text;
    if (content.type === "image" || content.type === "image_url") return "[image omitted]";
    if (content.content != null) return flattenContent(content.content);
    try {
      return JSON.stringify(content);
    } catch {
      return "";
    }
  }
  return String(content);
}

/**
 * Normalize an OpenAI or Anthropic message list into duck.ai's
 * [{role, content:string}] shape, preserving assistant tool calls and
 * tool results as readable text so the model sees them.
 */
function toDuckMessages(messages, flavor = "openai") {
  const out = [];
  const systemChunks = [];
  for (const m of messages || []) {
    if (!m || typeof m !== "object") continue;
    const role = m.role;
    if (role === "system" || role === "developer") {
      const text = flattenContent(m.content);
      if (text) systemChunks.push(text);
      continue;
    }
    if (role === "tool") {
      const label = m.tool_call_id || m.name || "tool";
      out.push({ role: "user", content: `[tool result ${label}]\n${flattenContent(m.content)}` });
      continue;
    }
    if (role === "assistant") {
      const parts = [];
      const text = flattenContent(m.content);
      if (text) parts.push(text);
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          const name = tc?.function?.name || tc?.name;
          const args = tc?.function?.arguments ?? tc?.input ?? {};
          parts.push(`${SENTINEL_OPEN} ${JSON.stringify({ name, arguments: args })}${SENTINEL_CLOSE}`);
        }
      }
      // Anthropic tool_use blocks arrive inside content.
      if (Array.isArray(m.content)) {
        for (const blk of m.content) {
          if (blk && blk.type === "tool_use") {
            parts.push(
              `${SENTINEL_OPEN} ${JSON.stringify({ name: blk.name, arguments: blk.input || {} })}${SENTINEL_CLOSE}`
            );
          }
        }
      }
      out.push({ role: "assistant", content: parts.join("\n") });
      continue;
    }
    // Anthropic tool_result blocks live in a user message.
    if (Array.isArray(m.content)) {
      const blocks = m.content.map((blk) => {
        if (blk && blk.type === "tool_result") {
          const id = blk.tool_use_id || "tool";
          return `[tool result ${id}]\n${flattenContent(blk.content)}`;
        }
        return flattenContent(blk);
      });
      out.push({ role: "user", content: blocks.filter(Boolean).join("\n") });
      continue;
    }
    out.push({ role: "user", content: flattenContent(m.content) });
  }

  // duck.ai requires alternating turns; consecutive same-role messages return
  // 400 ERR_BAD_REQUEST. Merge them, preserving order.
  const merged = [];
  for (const m of out) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role) {
      prev.content = [prev.content, m.content].filter(Boolean).join("\n\n");
    } else {
      merged.push({ ...m });
    }
  }

  // duck.ai rejects role:system (400). Prepend the collected instructions as
  // a user turn so the model still sees them.
  if (systemChunks.length) {
    merged.unshift({ role: "user", content: `## Instructions\n${systemChunks.join("\n\n")}` });
  }
  // Back-to-back user turns after the unshift would 400 again.
  const final = [];
  for (const m of merged) {
    const prev = final[final.length - 1];
    if (prev && prev.role === m.role) {
      prev.content = [prev.content, m.content].filter(Boolean).join("\n\n");
    } else {
      final.push(m);
    }
  }
  return final;
}

/** Scan one balanced JSON object starting at or after `start`. */
function scanObject(text, start) {
  let i = text.indexOf("{", start);
  if (i === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let j = i; j < text.length; j++) {
    const ch = text[j];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        const raw = text.slice(i, j + 1);
        try {
          return { value: JSON.parse(raw), end: j + 1, start: i };
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Extract sentinel tool calls from model text.
 * @returns {{content:string, toolCalls:Array<{id,name,arguments:string}>}}
 */
function parseToolCalls(text) {
  const src = String(text || "");
  const toolCalls = [];
  const spans = [];
  let cursor = 0;

  const findOpen = (from) => {
    let best = -1;
    let bestPrefix = null;
    for (const p of PREFIXES) {
      const at = src.indexOf(p, from);
      if (at !== -1 && (best === -1 || at < best)) {
        best = at;
        bestPrefix = p;
      }
    }
    return best === -1 ? null : { at: best, prefix: bestPrefix };
  };

  while (true) {
    const found = findOpen(cursor);
    if (!found) break;
    const open = found.at;
    const scanned = scanObject(src, open + found.prefix.length);
    if (!scanned) {
      cursor = open + found.prefix.length;
      continue;
    }
    let after = scanned.end;
    while (after < src.length && /\s/.test(src[after])) after++;
    if (!src.startsWith(SENTINEL_CLOSE, after)) {
      cursor = open + found.prefix.length;
      continue;
    }
    const obj = scanned.value || {};
    const name = obj.name || obj.tool || obj.function;
    if (typeof name !== "string" || !name) {
      cursor = scanned.end;
      continue;
    }
    let args = obj.arguments ?? obj.args ?? obj.input ?? {};
    if (typeof args !== "string") args = JSON.stringify(args);
    toolCalls.push({
      id: `call_${crypto.randomBytes(12).toString("hex")}`,
      name,
      arguments: args,
    });
    spans.push([open, after + SENTINEL_CLOSE.length]);
    cursor = after + SENTINEL_CLOSE.length;
  }

  // Remove sentinel spans from the visible content.
  let content = "";
  let last = 0;
  for (const [s, e] of spans) {
    content += src.slice(last, s);
    last = e;
  }
  content += src.slice(last);

  return {
    content: content.replace(/[ \t]+\n/g, "\n").trim(),
    toolCalls,
  };
}

/**
 * Incremental content emitter that never leaks a partial sentinel.
 * Feed chunks; it returns the safe text to emit now. Call flush() at the end.
 */
class SentinelFilter {
  constructor() {
    this.buffer = "";
    this.emitted = 0;
    this.locked = false; // once a sentinel starts, stop emitting text
    this.hold = HOLD;
  }

  push(chunk) {
    this.buffer += chunk;
    if (this.locked) return "";
    let open = -1;
    for (const p of PREFIXES) {
      const at = this.buffer.indexOf(p);
      if (at !== -1 && (open === -1 || at < open)) open = at;
    }
    if (open !== -1) {
      this.locked = true;
      const slice = this.buffer.slice(this.emitted, open);
      this.emitted = open;
      return slice;
    }
    const safe = this.buffer.length - this.hold;
    if (safe > this.emitted) {
      const slice = this.buffer.slice(this.emitted, safe);
      this.emitted = safe;
      return slice;
    }
    return "";
  }

  flush() {
    if (this.locked) return "";
    const slice = this.buffer.slice(this.emitted);
    this.emitted = this.buffer.length;
    return slice;
  }
}

/** Rough token estimate so clients that require `usage` get something sane. */
function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || "").length / 4));
}

module.exports = {
  MAX_PROMPT_CHARS,
  MAX_SYSTEM_CHARS,
  promptBudget,
  contentChars,
  trimSystem,
  fitMessages,
  SENTINEL_OPEN,
  SENTINEL_CLOSE,
  buildToolPrompt,
  flattenContent,
  toDuckMessages,
  parseToolCalls,
  SentinelFilter,
  estimateTokens,
  injectToolDirective,
};
