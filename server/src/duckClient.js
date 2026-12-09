const https = require("https");
const crypto = require("crypto");
const { JSDOM } = require("jsdom");
const { HttpsProxyAgent } = require("https-proxy-agent");
const { SocksProxyAgent } = require("socks-proxy-agent");

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

// Upstream is fronted by a CDN that silently blackholes some datacenter egress
// ranges (a TLS handshake to duck.ai hangs from Render's Oregon zone while the
// same request from a residential IP completes in <500ms). duckduckgo.com
// serves the identical /duckchat/v1 surface, so the host is configurable.
const BASE = (process.env.DUCK_BASE || "https://duck.ai").replace(/\/+$/, "");
const HOST = new URL(BASE).hostname;

// Optional egress proxy. Needed on hosts whose datacenter range the CDN drops:
// the proxy must offer a sticky session, because the JSA proof is bound to the
// TCP connection and a rotating residential exit invalidates it mid-flight.
const PROXY_URL = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.DUCK_PROXY || "";

function makeAgent(maxSockets) {
  const opts = { keepAlive: true, maxSockets };
  if (!PROXY_URL) return new https.Agent(opts);
  // Residential providers ship both flavours; the scheme decides the agent.
  if (/^socks/i.test(PROXY_URL)) return new SocksProxyAgent(PROXY_URL, opts);
  return new HttpsProxyAgent(PROXY_URL, opts);
}

const b64 = (buf) => Buffer.from(buf).toString("base64");
const sha256b64 = (s) => b64(crypto.createHash("sha256").update(s).digest());
const b64json = (o) => b64(Buffer.from(JSON.stringify(o)));

// Upstream reports input problems as an SSE `action:"error"` frame rather than
// an HTTP status, so they must be classified here or they look retryable.
const DEBUG = process.env.DUCK_DEBUG === "1";
const debug = (...args) => {
  if (DEBUG) console.log("[duck]", ...args);
};

const INPUT_ERRORS = new Set([
  "ERR_INPUT_LIMIT",
  "ERR_BAD_REQUEST",
  "ERR_UNSUPPORTED_MODEL",
  "ERR_CONVERSATION_LIMIT",
]);

// 418 ERR_CHALLENGE and 429 ERR_RATE_LIMIT are gates, not proof expiry: the
// gate opens by waiting. Re-handshaking the instant one lands re-arms it, which
// is how a single gated request used to burn every attempt in under a minute.
// The model listing is stable for hours and every agent fetches it on start-up.
const MODELS_TTL = 5 * 60 * 1000;

const GATE = {
  // A 429 is a real throttle and needs a long wait; a 418 is a rejected
  // challenge and is answered with a new mint plus a short pause.
  base: { 418: 4000, 429: 12000 },
  fallback: 3000,
  max: 60000,
};

class DuckError extends Error {
  constructor(message, status = null, permanent = false) {
    super(message);
    this.name = "DuckError";
    this.status = status;
    this.permanent = permanent;
  }
}

function toParts(messages) {
  // duck.ai only accepts `user` and `assistant` roles upstream; a `system`
  // message returns 400 ERR_BAD_REQUEST. Fold system/developer instructions
  // into the user turn so they still reach the model.
  //
  // Assistant history must use `{content:"", parts:[...]}` — sending a plain
  // content string on an assistant turn is rejected with 400 (verified against
  // the live endpoint; the web client does exactly this).
  return messages.map((m) => {
    const role = m.role === "system" || m.role === "developer" ? "user" : m.role;
    if (role === "assistant") {
      const parts = Array.isArray(m.content)
        ? m.content.map((b) =>
            typeof b === "string" ? { type: "text", text: b } : { type: "text", text: b?.text ?? "" }
          )
        : [{ type: "text", text: m.content ?? "" }];
      return { role, content: "", parts };
    }
    return {
      role,
      content: typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content,
    };
  });
}

// Run the duck.ai jsa challenge under jsdom, mirroring a plain Chrome report.
async function solveChallenge(src, ua = UA) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: BASE + "/",
    userAgent: ua,
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const w = dom.window;
  try {
    Object.defineProperty(w.navigator, "userAgent", { get: () => ua, configurable: true });
    Object.defineProperty(w.navigator, "appVersion", {
      get: () => ua.replace("Mozilla/", ""),
      configurable: true,
    });
    Object.defineProperty(w.navigator, "webdriver", { get: () => false, configurable: true });
  } catch {
    /* ignore */
  }
  // jsdom has no layout engine; the probe only needs a non-empty box.
  const proto = w.Element.prototype;
  for (const [prop, val] of [
    ["offsetWidth", 17],
    ["offsetHeight", 35],
    ["scrollHeight", 19],
    ["clientWidth", 17],
    ["clientHeight", 35],
  ]) {
    Object.defineProperty(proto, prop, {
      get() {
        return this.__fake || val;
      },
      configurable: true,
    });
  }
  proto.getBoundingClientRect = () => ({
    width: 17,
    height: 35,
    top: 0,
    left: 0,
    right: 17,
    bottom: 35,
    x: 0,
    y: 0,
  });
  return await w.eval(src);
}

function buildProof(solved) {
  const proof = { ...solved };
  proof.client_hashes = (solved.client_hashes || []).map(sha256b64);
  proof.meta = {
    ...(solved.meta || {}),
    origin: BASE,
    stack:
      `Error\nat l (${BASE}/dist/duckai-dist/entry.duckai.js:2:2129171)\n` +
      `at async ${BASE}/dist/duckai-dist/entry.duckai.js:2:1859809`,
    duration: "58",
  };
  return b64json(proof);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// duck.ai returns the image as a bare base64 string; sniff its container.
function sniffImageMime(b64) {
  if (b64.startsWith("/9j/")) return "image/jpeg";
  if (b64.startsWith("iVBORw0KGgo")) return "image/png";
  if (b64.startsWith("R0lGOD")) return "image/gif";
  if (b64.startsWith("UklGR")) return "image/webp";
  return "image/jpeg";
}

// Parse the status body's fixedCostWindowUsage into a quota verdict.
function parseQuota(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const windows = (data && data.fixedCostWindowUsage && data.fixedCostWindowUsage.windows) || [];
  const blockedWin = windows.find((w) => w && (w.isBlocked || w.percentUsed >= 100));
  if (!blockedWin) return { blocked: false, windows };
  return { blocked: true, resetAt: blockedWin.resetAt, percentUsed: blockedWin.percentUsed, windows };
}

class DuckClient {
  constructor({ ua = UA, timeout = 90000 } = {}) {
    this.ua = ua;
    this.timeout = timeout;
    this.feVersion = "";
    // Challenge proof is valid for a window; cache it so a conversation costs
    // one handshake instead of three requests per message.
    this._proof = null;
    this._proofAt = 0;
    this._proofInflight = null;
    this._proofTTL = 180000;
    // The proof is cached for a window; the floor only guards proactive
    // refreshes. A rejected proof is cleared and re-minted instead.
    this._mintFloor = 15000;
    // The proof is bound to the socket it was issued on, so handshake and chat
    // share one long-lived agent.
    this._agent = null;
  }

  _getAgent() {
    if (!this._agent || this._agent.destroyed) {
      this._agent = makeAgent(2);
    }
    return this._agent;
  }

  // Single-flight: concurrent callers await the same handshake, never race it.
  async _getProof(force = false) {
    const age = Date.now() - this._proofAt;
    const fresh = this._proof && age < this._proofTTL;
    // `force` means "the server rejected this proof"; callers clear it first,
    // so this floor only dampens proactive refresh from a live proof.
    if (fresh && (!force || age < this._mintFloor)) return this._proof;
    if (this._proofInflight) return this._proofInflight;
    this._proofInflight = (async () => {
      const agent = this._getAgent();
      await this._bootstrap(agent);
      const solved = await solveChallenge(await this._challenge(agent), this.ua);
      if (solved && solved.__error) throw new DuckError(`challenge error: ${solved.__error}`);
      const proof = buildProof(solved);
      this._proof = proof;
      this._proofAt = Date.now();
      return proof;
    })();
    try {
      return await this._proofInflight;
    } finally {
      this._proofInflight = null;
    }
  }

  close() {
    if (this._agent && !this._agent.destroyed) this._agent.destroy();
    this._agent = null;
  }

  _headers(extra = {}) {
    return {
      "User-Agent": this.ua,
      "Accept-Language": "en-US,en;q=0.9",
      "Accept-Encoding": "identity",
      Connection: "keep-alive",
      Origin: BASE,
      Referer: BASE + "/",
      ...extra,
    };
  }

  // Resolve as soon as the response head arrives so the body can be streamed.
  _request(agent, method, path, headers, body) {
    return new Promise((resolve, reject) => {
      const req = https.request({ method, hostname: HOST, path, headers, agent }, resolve);
      req.on("error", reject);
      req.setTimeout(this.timeout, () => req.destroy(new DuckError("request timed out")));
      if (body) req.write(body);
      req.end();
    });
  }

  async _text(res) {
    let out = "";
    for await (const chunk of res) out += chunk.toString("utf8");
    return out;
  }

  async _bootstrap(agent) {
    const res = await this._request(agent, "GET", "/", this._headers());
    const html = await this._text(res);
    const tag = /data-version-tag="([^"]*)"/.exec(html);
    const sha = /data-version-sha="([^"]*)"/.exec(html);
    this.feVersion = `${tag ? tag[1] : "dev"}-${sha ? sha[1] : "hash"}`;
  }

  async _challenge(agent) {
    const res = await this._request(
      agent,
      "GET",
      "/duckchat/v1/status",
      this._headers({ "x-vqd-accept": "1", "Cache-Control": "no-store", "x-fe-version": this.feVersion })
    );
    const text = await this._text(res); // drain so the socket is reusable
    const raw = res.headers["x-vqd-hash-1"];
    if (!raw) {
      // Missing challenge usually means the daily free quota is spent; surface
      // that instead of a cryptic error.
      const quota = parseQuota(text);
      if (quota && quota.blocked) {
        throw new DuckError(`daily quota exhausted (resets ${quota.resetAt})`, 429, true);
      }
      const code = res.statusCode === 200 ? 418 : res.statusCode;
      throw new DuckError(`no challenge (HTTP ${res.statusCode})`, code);
    }
    return Buffer.from(raw, "base64").toString("utf8");
  }

  _chatHeaders(proof, tools = {}) {
    const { webSearch = false, imageGeneration = false } = tools;
    const h = this._headers({
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "x-fe-version": this.feVersion,
      "x-fe-signals": b64json({
        start: Date.now(),
        events: [{ name: "action", delta: 1200, trusted: true }],
        end: 1500,
      }),
      "X-Vqd-Hash-1": proof,
    });
    // Tools are enabled via headers, not the request body (per duck.ai bundle).
    // Experimental: upstream may still reject; plain chat is unaffected.
    if (webSearch || imageGeneration) {
      const purposes = ["user-location"];
      if (imageGeneration) purposes.push("image-generation");
      if (webSearch) purposes.push("web-search");
      const capabilities = [];
      if (webSearch) capabilities.push("WebSearch", "SearchResults", "RelatedSearchTerms");
      if (imageGeneration) capabilities.push("GenerateImage");
      h["x-duckai-continuation"] = "resubmit-context";
      h["x-duckai-consent-purposes"] = purposes.join(",");
      h["x-duckai-tool-approval"] = webSearch ? "web-search" : "image-generation";
      h["x-duckai-client-tools"] = JSON.stringify({ version: 1, capabilities });
    }
    return h;
  }

  async models() {
    // The listing changes rarely and is fetched by every agent on start-up, so a
    // warm process answers from cache instead of spending gateway budget.
    if (this._modelsCache && Date.now() - this._modelsAt < MODELS_TTL) return this._modelsCache;
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const data = await this._fetchModels();
        this._modelsCache = data;
        this._modelsAt = Date.now();
        return data;
      } catch (e) {
        last = e;
        const status = e instanceof DuckError ? e.status : null;
        if (status !== 418 && status !== 429 && !(status >= 500)) throw e;
        await sleep(Math.min(GATE.base[status] * 2 ** attempt + Math.floor(Math.random() * 1000), GATE.max));
      }
    }
    throw last;
  }

  async _fetchModels() {
    const agent = makeAgent(1);
    try {
      await this._bootstrap(agent);
      const st = await this._request(
        agent,
        "GET",
        "/duckchat/v1/status",
        this._headers({ "x-vqd-accept": "1", "x-fe-version": this.feVersion })
      );
      await this._text(st);
      const raw = st.headers["x-vqd-hash-1"];
      const headers = this._headers({ "x-fe-version": this.feVersion });
      if (raw) headers["X-Vqd-Hash-1"] = raw;
      const res = await this._request(agent, "GET", "/duckchat/v1/models", headers);
      const text = await this._text(res);
      if (res.statusCode !== 200) {
        throw new DuckError(`models ${res.statusCode}: ${text.slice(0, 160)}`, res.statusCode);
      }
      let data = JSON.parse(text);
      if (!Array.isArray(data)) data = data.models || data.data || [];
      return data.map((m) => {
        if (typeof m === "string") return { id: m };
        const id = m.model || m.id || m.name;
        if (!id) return { id: null, raw: m };
        const tools = Array.isArray(m.supportedTools) ? m.supportedTools : [];
        return {
          id,
          name: m.name || null,
          provider: m.provider || null,
          supportsImageUpload: m.supportsImageUpload === true,
          supportedReasoningEffort: m.supportedReasoningEffort || [],
          accessTier: m.accessTier || [],
          hasAccess: m.entityHasAccess !== false,
          webSearch: tools.includes("WebSearch"),
          imageGeneration: tools.includes("GenerateImage"),
          tools,
        };
      });
    } finally {
      agent.destroy();
    }
  }

  async usage() {
    const agent = this._getAgent();
    const res = await this._request(
      agent,
      "GET",
      "/duckchat/v1/status",
      this._headers({ "x-vqd-accept": "1", "x-fe-version": this.feVersion })
    );
    const text = await this._text(res);
    return parseQuota(text) || { blocked: false, raw: text.slice(0, 200) };
  }

  async *stream(model, messages, options = {}) {
    const {
      conversationId,
      webSearch = false,
      imageGeneration = false,
      canUseTools = false,
      onImage = null,
    } = options;

    const payload = {
      model,
      messages: toParts(messages),
      canUseTools,
      reasoningEffort: "none",
      canUseApproxLocation: null,
      canDelegateImageGeneration: null,
      canShowGreeting: false,
    };
    // duck.ai's chat body accepts only model + messages (+ canUseTools bool).
    // conversationId / webSearch / imageGeneration are NOT body fields - sending
    // them truthy returns 400. Tools travel in headers (_chatHeaders); memory
    // works by resending history, not a server-side conversation id.
    const body = JSON.stringify(payload);
    // The upstream ceiling is measured on the flattened prompt text, so log the
    // text total next to the serialized body size: a mismatch between the two is
    // how an "under budget" request still gets ERR_INPUT_LIMIT.
    if (DEBUG) {
      const text = (messages || []).reduce((n, m) => n + String((m && m.content) || "").length, 0);
      console.log(`[duck] body=${body.length}B msgs=${(messages || []).length} text=${text}c`);
      const dir = process.env.DUCK_PROMPT_DIR;
      if (dir) {
        const fs = require("fs");
        const path = require("path");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `prompt-${Date.now()}.json`), JSON.stringify(messages));
      }
    }

    let last = "";
    let status = null;
    // Mint on entry so the first attempt never pays for a handshake it does not
    // need; refreshes happen only after a gate has been waited out.
    let refresh = true;
    let gateStreak = 0;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        // Re-read the agent every attempt: a gate resets it (this.close()).
        const agent = this._getAgent();
        const proof = await this._getProof(refresh);
        refresh = false;

        const res = await this._request(
          agent,
          "POST",
          "/duckchat/v1/chat",
          this._chatHeaders(proof, { webSearch, imageGeneration }),
          body
        );
        if (res.statusCode === 200) {
          yield* this._parseSSE(res, onImage);
          return;
        }
        status = res.statusCode;
        const bodyText = await this._text(res);
        last = bodyText.slice(0, 400);
        // Upstream sends 418/429 for both gating and hard limits, so the JSON
        // `type` decides whether another attempt can possibly succeed.
        let bodyType = null;
        try {
          bodyType = JSON.parse(bodyText).type;
        } catch {
          /* not JSON: treat as a transport-level status */
        }
        debug(`attempt ${attempt + 1} status=${status} type=${bodyType || "-"}`);
        if (bodyType && INPUT_ERRORS.has(bodyType)) {
          throw new DuckError(`${bodyType}: ${last}`, status, true);
        }
        // 404/403 = model gated for this session; retrying won't help.
        if (!this._retryable(status)) throw new DuckError(`chat ${status}: ${last}`, status);
        // Gate: wait it out first; the proof is refreshed after the sleep.
        refresh = status === 418 || status === 429;
      } catch (e) {
        if (e instanceof DuckError && e.permanent) throw e;
        if (e instanceof DuckError && e.status != null && !this._retryable(e.status)) throw e;
        status = e instanceof DuckError ? e.status : null;
        last = String((e && e.message) || e).slice(0, 400);
        refresh = status === 418 || status === 429;
      }
      debug(`attempt ${attempt + 1} status=${status} ${last.slice(0, 160)}`);
      if (attempt === 4) break;
      // duck.ai throttles by IP with a cooldown. 429 needs a long wait so the
      // window clears; 418 climbs slower. Jitter keeps two clients from
      // re-syncing on the same edge.
      const base = GATE.base[status] || GATE.fallback;
      const backoff = Math.min(base * 2 ** attempt + Math.floor(Math.random() * 2000), GATE.max);
      await sleep(backoff);
      if (status === 418 || status === 429) {
        gateStreak += 1;
        // 418: a rejected challenge stays rejected on every socket, so the next
        // attempt gets a new one. 429: throttled, not challenged — keep the proof
        // and wait, no handshake spent.
        this.close();
        if (status === 418) {
          this._proof = null;
          refresh = true;
        } else {
          refresh = false;
        }
      }
    }
    throw new DuckError(`chat failed after 5 attempts: ${last}`, status);
  }

  _retryable(status) {
    return status === 418 || status === 429 || status >= 500;
  }

  async *_parseSSE(res, onImage) {
    let buf = "";
    for await (const chunk of res) {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") return;
        let ev;
        try {
          ev = JSON.parse(data);
        } catch {
          continue;
        }
        if (ev.action === "error") {
          const type = ev.type || "ERR_UPSTREAM";
          const status = typeof ev.status === "number" ? ev.status : null;
          // Input/format errors are deterministic: the same payload fails the
          // same way, so retrying only burns quota and wall-clock time.
          const permanent =
            INPUT_ERRORS.has(type) || status === 400 || status === 404 || status === 413;
          throw new DuckError(`${type}${ev.message ? `: ${ev.message}` : ""}`, status, permanent);
        }
        // Generated image arrives as a ui-component with inline b64Image.
        if (ev.data && typeof ev.data.b64Image === "string" && ev.data.b64Image) {
          if (typeof onImage === "function") {
            onImage({
              b64: ev.data.b64Image,
              mime: sniffImageMime(ev.data.b64Image),
              title: ev.data.title || null,
              toolCallId: ev.toolCallId || null,
            });
          }
          continue;
        }
        if (typeof ev.message === "string" && ev.message) yield ev.message;
      }
    }
  }

  async chat(model, messages, options = {}) {
    let out = "";
    for await (const chunk of this.stream(model, messages, options)) out += chunk;
    return out;
  }
}

module.exports = { DuckClient, DuckError, BASE, UA, solveChallenge, GATE };
