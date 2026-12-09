const express = require("express");
const crypto = require("crypto");
const cors = require("cors");
const https = require("https");
const dns = require("dns").promises;
const { DuckClient, DuckError } = require("./duckClient");
const { mountOpenAI } = require("./openai");
const { mountAnthropic } = require("./anthropic");

const MODELS_TTL = 5 * 60 * 1000;
// Anthropic's list schema wants a timestamp per model; upstream publishes none,
// so every model carries the same honest constant instead of a fake release date.
const MODEL_CREATED_AT = "2025-01-01T00:00:00Z";
const DEFAULT_MODEL = "gpt-5.4-mini";
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MIN || 60);

// Session store for maintaining chat context (in-memory, swap for Redis in production)
const sessions = new Map();

function createApp({ client: injectedClient } = {}) {
  const app = express();
  if (process.env.TRUST_PROXY === "1") app.set("trust proxy", 1);
  app.use(cors());
  app.use(express.json({ limit: "1mb" }));

  // Access log: one line per request. Without it, "the agent hung" and "the
  // agent never called us" look identical from the outside.
  app.use((req, res, next) => {
    const started = Date.now();
    res.on("finish", () => {
      console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - started}ms`);
    });
    next();
  });

  // Optional payload capture: an agent that hangs after message_start is
  // indistinguishable from one we answered wrongly, so let the operator keep
  // the exact body it sent and replay it with curl.
  if (process.env.DUMP_DIR) {
    const fs = require("fs");
    const path = require("path");
    app.use((req, _res, next) => {
      if (req.method === "POST" && req.body) {
        const name = `${Date.now()}-${req.path.replace(/[^a-z0-9]+/gi, "_")}.json`;
        try {
          fs.writeFileSync(path.join(process.env.DUMP_DIR, name), JSON.stringify(req.body, null, 2));
        } catch {
          /* capture is best-effort; never fail a request over it */
        }
      }
      next();
    });
  }

  // Optional bearer-key gate. Set API_KEY on Render (or locally) to keep a
  // public deployment from draining the shared duck.ai quota. Accepts both
  // `Authorization: Bearer <key>` (OpenAI clients) and `x-api-key` (Anthropic).
  const API_KEY = process.env.API_KEY || "";
  app.use((req, res, next) => {
    if (!API_KEY || req.path === "/health") return next();
    const auth = req.headers.authorization || "";
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const headerKey = String(req.headers["x-api-key"] || "").trim();
    if (bearer === API_KEY || headerKey === API_KEY) return next();
    return res.status(401).json({
      error: {
        message: "invalid API key",
        type: "authentication_error",
        code: "invalid_api_key",
      },
    });
  });

  // Rate limiter using clientId for per-session limits when provided
  const hits = new Map();
  app.use((req, res, next) => {
    if (req.path === "/health") return next();
    const now = Date.now();
    const key = req.body?.sessionId || req.ip || "unknown";
    let entry = hits.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + 60_000 };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > RATE_LIMIT) {
      res.setHeader("Retry-After", Math.ceil((entry.resetAt - now) / 1000));
      return res.status(429).json({ error: { message: "rate limit exceeded", type: "RateLimit" } });
    }
    next();
  });
  // Keep the map from growing unbounded under many distinct clients.
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (now >= v.resetAt) hits.delete(k);
  }, 60_000);
  sweeper.unref?.();

  // Injectable for tests: the Anthropic/OpenAI translation layer can be
  // verified end to end without spending upstream quota.
  const client = injectedClient || new DuckClient();
  let modelsCache = { at: 0, body: null };

  const fail = (res, err) => {
    const status = err instanceof DuckError && err.status ? err.status : 502;
    res.status(status).json({ error: { message: err.message, type: err.name || "error" } });
  };

  app.get("/health", (_req, res) => res.json({ ok: true, uptime: process.uptime() }));
  // Reachability probe for the upstream host, behind the same API key gate as
  // the rest of /v1. Exists because "the request hangs" is indistinguishable
  // between DNS, blocked egress, and a slow upstream from the outside.
  app.get("/diag/upstream", async (req, res) => {
    const allowed = new Set(["duck.ai", "duckduckgo.com", "api.github.com"]);
    const target = String(req.query.host || "duck.ai");
    if (!allowed.has(target)) {
      return res.status(400).json({ error: { message: `host must be one of ${[...allowed].join(", ")}` } });
    }
    const out = { host: target };
    const t0 = Date.now();
    try {
      out.dns = {
        ms: Date.now() - t0,
        addrs: await Promise.race([
          dns.lookup(target, { all: true }),
          new Promise((_r, reject) =>
            setTimeout(() => reject(Object.assign(new Error("dns timeout"), { code: "EDNSTIMEOUT" })), 5000),
          ),
        ]),
      };
    } catch (err) {
      out.dns = { ms: Date.now() - t0, error: err.code || err.message };
    }
    out.get = await new Promise((resolve) => {
      const started = Date.now();
      const req = https.get(
        { host: target, path: "/", timeout: 8000, headers: { "user-agent": "Mozilla/5.0" } },
        (r) => {
          r.resume();
          r.on("end", () => resolve({ status: r.statusCode, ms: Date.now() - started }));
          r.on("error", (e) => resolve({ error: e.code || e.message, ms: Date.now() - started }));
        },
      );
      req.on("timeout", () => {
        req.destroy();
        resolve({ error: "socket timeout", ms: Date.now() - started });
      });
      req.on("error", (e) => resolve({ error: e.code || e.message, ms: Date.now() - started }));
    });
    res.json(out);
  });

  // Run reset, on demand. A free-plan machine cannot reset its own run: there is
  // no /v1/machines/{id}/restart (it answers 404 — the CLI's `restart` is
  // stop+start client-side), POST /start on a running machine leaves runStartedAt
  // alone, and a manual suspend is not undone by wake. So somebody off-box has to
  // do suspend -> start.
  //
  //   POST /uptime/cycle
  //   POST /uptime/cycle { "dryRun": true }
  //
  // The machine must not do this to itself: a suspend answers the request that
  // asked for it, so the process is gone before it can send the start and the box
  // stays down until a human wakes it. That is not a hypothesis — it was measured
  // here (502 to the caller, twelve 503s on the public URL, recovered only by a
  // manual start). The proven path is a GitHub runner, so this endpoint dispatches
  // the workflow and returns immediately; the runner owns the suspend/start.
  //
  // Direct suspend/start is still available for a caller on a *different* host
  // that configured the machine and key, which is what `machine`/`ibKey` are for.
  app.post("/uptime/cycle", async (req, res) => {
    const dryRun = Boolean(req.body?.dryRun);
    const repo = String(req.body?.repo || process.env.GH_REPO || "");
    const token = String(req.body?.ghToken || process.env.GH_TOKEN || "");
    const workflow = String(req.body?.workflow || process.env.GH_WORKFLOW || "uptime.yml");
    const ref = String(req.body?.ref || process.env.GH_REF || "main");

    if (repo && token) {
      try {
        const r = await fetch(
          `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: "application/vnd.github+json",
              "Content-Type": "application/json",
              "User-Agent": "bilyabits-mrduck",
            },
            body: JSON.stringify({ ref, inputs: dryRun ? { dry_run: true } : {} }),
            signal: AbortSignal.timeout(20_000),
          }
        );
        if (r.status >= 300) {
          const detail = await r.text().catch(() => "");
          return res.status(502).json({
            dispatched: false,
            reason: "dispatch refused",
            status: r.status,
            detail: detail.slice(0, 300),
            repo,
            workflow,
          });
        }
        // 204 is the success answer; there is no run id in it. The caller polls
        // /v1/machines and the public URL, which is what the runner is measured on.
        return res.status(202).json({
          dispatched: true,
          dryRun,
          repo,
          workflow,
          ref,
          note: "the runner performs suspend -> start; poll the public URL",
        });
      } catch (err) {
        return res.status(502).json({ dispatched: false, reason: "dispatch error", error: err.message });
      }
    }

    // No runner configured: fall back to doing it directly, but never on this host.
    const machine = String(
      req.body?.machine || process.env.INSTABOX_MACHINE || process.env.IB_MACHINE || ""
    );
    const ibKey = String(req.body?.ibKey || process.env.INSTABOX_API_KEY || "");
    const self = String(process.env.IB_MACHINE || process.env.INSTABOX_MACHINE || "");
    if (!machine || !ibKey) {
      return res.status(400).json({
        error: {
          message:
            "no runner configured: set GH_REPO + GH_TOKEN (dispatches a workflow), " +
            "or pass machine + ibKey to suspend/start from a different host",
        },
      });
    }
    if (machine === self) {
      return res.status(409).json({
        error: {
          message:
            "this is the machine being cycled: a self-suspend kills the request before " +
            "the start can be sent. Configure GH_REPO + GH_TOKEN, or call this from another host",
        },
        machine,
      });
    }

    const api = async (path, method = "GET") => {
      const r = await fetch(`https://api.instabox.sh${path}`, {
        method,
        headers: {
          "X-API-Key": ibKey,
          "Content-Type": "application/json",
          ...(method === "POST" ? { "Idempotency-Key": crypto.randomUUID() } : {}),
        },
        body: method === "POST" ? "{}" : undefined,
        signal: AbortSignal.timeout(30_000),
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    };

    // The platform reports a paused machine as "suspended" in some responses and
    // "paused" in others; both mean the same thing here.
    const waitFor = async (want, ms) => {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        const { body } = await api(`/v1/machines/${machine}`);
        const state = body?.state;
        if (want === "paused" ? state === "suspended" || state === "paused" : state === want) return body;
        await new Promise((r) => setTimeout(r, 1000));
      }
      return null;
    };

    const t0 = Date.now();
    try {
      const before = await api(`/v1/machines/${machine}`);
      if (before.status !== 200 || !before.body) {
        return res.status(502).json({ cycled: false, reason: "machine read failed", detail: before });
      }
      const b = before.body;
      if (b.cooldownUntil && new Date(b.cooldownUntil) > new Date()) {
        // A cooldown refuses every wake, so cycling now would only fail. Report it
        // instead; the caller retries after cooldownUntil.
        return res.status(409).json({ cycled: false, reason: "cooldown", cooldownUntil: b.cooldownUntil });
      }
      if (dryRun) {
        return res.json({
          cycled: false,
          dryRun: true,
          state: b.state ?? null,
          runStartedAt: b.runStartedAt ?? null,
          maxRunMinutes: b.maxRunMinutes ?? null,
          cooldownUntil: b.cooldownUntil ?? null,
          ms: Date.now() - t0,
        });
      }

      const sus = await api(`/v1/machines/${machine}/suspend`, "POST");
      if (sus.status >= 300) {
        return res.status(502).json({ cycled: false, reason: "suspend refused", detail: sus });
      }
      const paused = await waitFor("paused", 40_000);

      const start = await api(`/v1/machines/${machine}/start`, "POST");
      if (start.status >= 300) {
        return res.status(502).json({ cycled: false, reason: "start refused", detail: start });
      }
      const running = await waitFor("running", 60_000);

      res.json({
        cycled: Boolean(running),
        pausedState: paused?.state ?? null,
        finalState: running?.state ?? null,
        runStartedBefore: b.runStartedAt ?? null,
        runStartedAfter: running?.runStartedAt ?? null,
        maxRunMinutes: running?.maxRunMinutes ?? null,
        cooldownUntil: running?.cooldownUntil ?? null,
        processesPreserved: running?.runtime?.processesPreserved ?? null,
        ms: Date.now() - t0,
      });
    } catch (err) {
      res.status(502).json({ cycled: false, reason: "error", error: err.message });
    }
  });

  // Session management endpoints
  app.post("/v1/sessions", (req, res) => {
    const sessionId = crypto.randomBytes(16).toString("hex");
    sessions.set(sessionId, { createdAt: Date.now(), messageCount: 0 });
    res.status(201).json({ sessionId, object: "session" });
  });

  app.get("/v1/sessions/:sessionId", (req, res) => {
    const session = sessions.get(req.params.sessionId);
    if (!session) return res.status(404).json({ error: { message: "session not found" } });
    res.json({ sessionId: req.params.sessionId, ...session, object: "session" });
  });

  app.delete("/v1/sessions/:sessionId", (req, res) => {
    const existed = sessions.delete(req.params.sessionId);
    if (!existed) return res.status(404).json({ error: { message: "session not found" } });
    res.json({ sessionId: req.params.sessionId, object: "session", deleted: true });
  });

  app.get("/v1/models", async (_req, res) => {
    try {
      if (modelsCache.body && Date.now() - modelsCache.at < MODELS_TTL) {
        return res.json(modelsCache.body);
      }
      const raw = await client.models();
      const data = raw.map((m) => ({
        ...m,
        object: "model",
        created: 0,
        owned_by: m.provider || "duck.ai",
        // Anthropic clients read `type` + `display_name`; harmless for OpenAI.
        type: "model",
        display_name: m.name || m.id,
        // Anthropic's list schema requires an ISO timestamp per model; a fixed
        // value is honest here because upstream publishes no release dates.
        created_at: MODEL_CREATED_AT,
      }));
      // One body serves both shapes: OpenAI reads object/data, Anthropic reads
      // data/has_more/first_id/last_id. Claude Code's gateway discovery rejects
      // the response outright when the pagination envelope is missing.
      const body = {
        object: "list",
        data,
        has_more: false,
        first_id: data.length ? data[0].id : null,
        last_id: data.length ? data[data.length - 1].id : null,
      };
      modelsCache = { at: Date.now(), body };
      res.json(body);
    } catch (err) {
      fail(res, err);
    }
  });

  app.get("/v1/usage", async (_req, res) => {
    try {
      const quota = await client.usage();
      res.json({ object: "usage", ...quota });
    } catch (err) {
      fail(res, err);
    }
  });

  app.post("/v1/chat", async (req, res) => {
    const body = req.body || {};
    const model = typeof body.model === "string" && body.model ? body.model : DEFAULT_MODEL;
    const messages = body.messages;
    const sessionId = body.sessionId;
    const stream = body.stream === true;
    const conversationId = body.conversationId;
    const webSearch = body.webSearch === true;
    const imageGeneration = body.imageGeneration === true;
    const canUseTools = body.canUseTools === true;

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: { message: "messages must be a non-empty array" } });
    }
    for (const m of messages) {
      const okRole = m && ["user", "assistant", "system"].includes(m.role);
      if (!okRole || typeof m.content !== "string") {
        return res.status(400).json({
          error: { message: "each message needs role user|assistant|system and string content" },
        });
      }
    }

    // Session context management - build message history from session
    let sessionMessages = [];
    if (sessionId) {
      const session = sessions.get(sessionId);
      if (session) {
        sessionMessages = session.messages || [];
        sessions.set(sessionId, { ...session, messageCount: (session.messageCount || 0) + 1 });
      }
    }

    // Combine session context with new messages
    const effectiveMessages = [...sessionMessages, ...messages];

    if (!stream) {
      try {
        const images = [];
        const text = await client.chat(model, effectiveMessages, {
          conversationId,
          webSearch,
          imageGeneration,
          canUseTools,
          onImage: (img) => images.push(img),
        });
        // Store updated conversation in session
        if (sessionId) {
          const session = sessions.get(sessionId);
          if (session) {
            sessions.set(sessionId, {
              ...session,
              messages: effectiveMessages,
            });
          }
        }
        const payload = {
          object: "chat.completion",
          model,
          message: { role: "assistant", content: text },
          sessionId: sessionId || undefined,
        };
        if (images.length) {
          payload.images = images.map((im) => ({
            mime: im.mime,
            title: im.title,
            dataUrl: `data:${im.mime};base64,${im.b64}`,
            b64: im.b64,
          }));
        }
        return res.json(payload);
      } catch (err) {
        return fail(res, err);
      }
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    if (res.flushHeaders) res.flushHeaders();

    // req 'close' fires once the buffered body is consumed; watch the response
    // instead so we only stop when the client actually goes away.
    let gone = false;
    res.on("close", () => {
      gone = true;
    });
    // A gated upstream can stall this stream for a minute or more while the
    // cooldown clears. SSE comments keep intermediaries from dropping an idle
    // connection; clients ignore frames that do not start with `data:`.
    const keepalive = setInterval(() => {
      if (gone || res.writableEnded) return;
      res.write(": keepalive\n\n");
    }, 10000);
    let fullResponse = "";
    try {
      for await (const chunk of client.stream(model, effectiveMessages, {
        conversationId,
        webSearch,
        imageGeneration,
        canUseTools,
        onImage: (img) => {
          if (gone || res.writableEnded) return;
          res.write(
            `data: ${JSON.stringify({
              image: {
                mime: img.mime,
                title: img.title,
                dataUrl: `data:${img.mime};base64,${img.b64}`,
              },
            })}\n\n`
          );
        },
      })) {
        if (gone || res.writableEnded) break;
        fullResponse += chunk;
        res.write(`data: ${JSON.stringify({ delta: chunk })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ done: true, sessionId: sessionId || undefined })}\n\n`);
      // Store conversation in session
      if (sessionId) {
        const session = sessions.get(sessionId);
        if (session) {
          sessions.set(sessionId, { ...session, messages: effectiveMessages });
        }
      }
    } catch (err) {
      res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
    } finally {
      clearInterval(keepalive);
      res.end();
    }
  });

  // Coding-agent protocol surfaces. Mounted last so the native endpoints above
  // (rich /v1/models, sessions, usage) win any path collision.
  mountOpenAI(app, client);
  mountAnthropic(app, client);

  return app;
}

module.exports = { createApp };
