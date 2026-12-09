# bilyabits-mrduck

> Self-hosted REST + OpenAI/Anthropic-compatible gateway for DuckDuckGo AI Chat.

A reverse-engineered, production-shaped API over `duck.ai` that speaks three
protocols simultaneously:

1. **Native REST** — buffered JSON, SSE streaming, sessions, usage.
2. **OpenAI Chat Completions** — `tools`, `tool_calls`, real streaming chunks.
3. **Anthropic Messages** — `tool_use`, `content_block_delta`, `count_tokens`.

The point of the third layer is that existing coding agents — opencode, Claude
Code, Codex, Cline, Continue, anything on `openai` or `@anthropic-ai/sdk` — can
use it as a provider without patching their SDKs.

---

## Table of contents

- [Status](#status)
- [Architecture](#architecture)
- [Repository layout](#repository-layout)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [API reference](#api-reference)
- [Upstream integration](#upstream-integration)
- [Tool-calling emulation](#tool-calling-emulation)
- [Coding-agent integration](#coding-agent-integration)
- [Deployment](#deployment)
- [Testing](#testing)
- [Design decisions](#design-decisions)
- [Failure modes and troubleshooting](#failure-modes-and-troubleshooting)
- [Limitations](#limitations)
- [Roadmap](#roadmap)
- [License](#license)

---

## Status

| area | state |
|---|---|
| Native chat (JSON + SSE) | stable |
| Image generation | stable (`gpt-6-luna`, `gpt-5.4-mini`) |
| Web search | stable (all accessible models except `mistral-small-2603`) |
| Sessions / history | stable (in-process) |
| OpenAI adapter | stable — 36/36 live assertions |
| Anthropic adapter | stable — 36/36 live assertions |
| Vendor-SDK round trip | verified with `openai` and `@anthropic-ai/sdk` |
| Render deployment | blueprint + CLI script ready; **not deployed from this repo** |
| InstaBox deployment | **live, upstream reachable** — chat, tools, streaming, both adapters verified |
| Docker image | Dockerfile provided; not built in CI |

"Stable" here means *verified against the live upstream at the time of writing*.
It is an unofficial client: upstream can change without notice.

---

## Architecture

```
                    ┌──────────────────────────────────────────────┐
  coding agents     │  opencode · Claude Code · Codex · Cline      │
  (vendor SDKs)     └───────────────┬──────────────────────────────┘
                                    │  OpenAI  /v1/chat/completions
                                    │  Anthropic /v1/messages
┌───────────────────────────────────▼──────────────────────────────┐
│  Express app  (server/src/app.js)                                │
│                                                                  │
│  auth ─ rate limit ─┬─ /v1/chat        (native JSON + SSE)       │
│                     ├─ /v1/models      (dual-shape)              │
│                     ├─ /v1/usage       (quota)                   │
│                     ├─ /v1/sessions    (in-process history)      │
│                     ├─ openai.js       (tool_calls + chunks)     │
│                     └─ anthropic.js    (tool_use + event stream) │
│                                    │                             │
│                        toolBridge.js  (protocol + parsing)       │
└────────────────────────────────────┼─────────────────────────────┘
                                     │  https, pinned keep-alive agent
┌────────────────────────────────────▼─────────────────────────────┐
│  DuckClient  (server/src/duckClient.js)                          │
│  JSA challenge → proof cache → SSE parse → retry/backoff → quota  │
└────────────────────────────────────┬─────────────────────────────┘
                                     │
                              duck.ai /duckchat/v1/*
```

Two processes share the same protocol knowledge:

- **Node** (`server/`) is the service.
- **Python** (`python/`) is the reference client and test bench. It is the
  fastest way to probe a new upstream behaviour before porting a fix.

---

## Repository layout

```
.
├── server/
│   ├── src/
│   │   ├── index.js         process entry, graceful shutdown
│   │   ├── app.js           routes, auth, rate limit, sessions, /uptime/cycle
│   │   ├── duckClient.js    challenge, headers, SSE, retry, quota, model cache
│   │   ├── toolBridge.js    sentinel protocol, message normalisation
│   │   ├── openai.js        /v1/chat/completions adapter
│   │   └── anthropic.js     /v1/messages adapter
│   ├── test/
│   │   ├── agents.test.js       36 live assertions, no mocks
│   │   ├── gate.test.js         retry policy against a scripted upstream (no network)
│   │   ├── claude-code.test.js  Claude Code shaped requests against FakeDuck
│   │   └── sdk-proof.mjs        vendor-SDK round-trip proof
│   ├── tools/               probe + sweep every advertised model
│   └── package.json
├── python/
│   ├── duck_client.py       reference client (mirrors duckClient.js)
│   ├── cli.py               chat CLI: spinner, images, sessions, proof cache
│   ├── test_retry.py        gate handling (no network)
│   ├── test_cli.py          CLI routing (no network)
│   ├── test_proof_cache.py  cross-process proof reuse (no network)
│   └── solve_challenge.js   JS challenge harness used by the Python path
├── scripts/                 deploy + uptime helpers (InstaBox, Render, Fly, HF, systemd)
├── .github/workflows/       uptime dispatch workflow (see below)
├── render.yaml, fly.toml, Dockerfile, docker-compose.yml, space/
└── README.md
```

### Where the project lives

- **Project**: [carljohnvillavito/bilyabits-mrduck](https://github.com/carljohnvillavito/bilyabits-mrduck) — code, issues, pull requests, releases. This is the only repository that matters for contributing.
- **Ops (private)**: `emeraldgod3v3/bilyabits-mrduck-ops` holds one workflow and three secrets, because GitHub Actions is disabled on the project's account. The deployed machine dispatches `uptime.yml` there so a runner can perform the `suspend -> start` a free-plan machine cannot do for itself. Nothing about the product lives there, and the copy in this repository is the documented one — fork-friendly, just not executable on this account.
- **API key**: the demo key in this README and in the tests is the one the live deployment accepts. Publishing it is deliberate: the point is that a reader can call the service immediately. It is rate limited per IP and sits behind the same upstream gate as everything else.

---

## Quick start

Requirements: **Node ≥ 18** (22 LTS recommended), optional Python ≥ 3.10.

```bash
cd server
npm install
cp .env.example .env        # optional: set API_KEY, PORT
npm start                   # http://localhost:3000
```

Smoke test:

```bash
curl -s http://localhost:3000/health
curl -s http://localhost:3000/v1/chat \
  -H 'content-type: application/json' \
  -d '{"model":"gpt-5.4-mini","messages":[{"role":"user","content":"say hi"}]}'
```

Streaming:

```bash
curl -N http://localhost:3000/v1/chat \
  -H 'content-type: application/json' \
  -d '{"model":"gpt-5.4-mini","stream":true,"messages":[{"role":"user","content":"count to 3"}]}'
```

Python client:

```bash
cd python
pip install -r requirements.txt
python3 cli.py chat "explain TCP handshake in 3 lines" -m gpt-5.4-mini --stream
```

`duck -h` and `duck chat -h` document every flag and its default. `-a` (or
`-all`) adds the worked examples and the environment table; it is deliberately
hidden from the flag list, because it changes what the help prints rather than
what the command does.

`--stream` streams through the service at `DUCK_API_URL` (default
`http://localhost:3000`) whether or not a session is used. If that service is
not running, the CLI falls back to a direct duck.ai stream — silently, because
that is the normal case for a phone or a fresh clone. `DUCK_DEBUG=1` prints the
one line explaining the fallback.
`--session-id` / `--session-start` are different: the service owns the session
store, so those require it and fail loudly when it is unreachable.

```bash
# stateful session through the service, then a follow-up that remembers it
SID=$(python3 cli.py chat "hi" --session-start --stream |& sed -n 's/^session: //p')
python3 cli.py chat "and now in one word?" --session-id "$SID" --stream

# against the deployed service, which expects the API key
DUCK_API_URL=https://your-service.example DUCK_API_KEY=sk-... \
  python3 cli.py chat "say ok" --stream
```

---

## Configuration

| variable | default | effect |
|---|---|---|
| `PORT` | `3000` | listen port |
| `API_KEY` | unset | when set, `/v1/*` requires `Authorization: Bearer <key>` or `x-api-key: <key>`. `/health` stays open |
| `RATE_LIMIT_PER_MIN` | `60` | in-process fixed-window limit per `sessionId` (native) or client IP |
| `TRUST_PROXY` | unset | set `1` behind a reverse proxy so `req.ip` is the real client |
| `DUCK_BASE` | `https://duck.ai` | upstream origin; `https://duckduckgo.com` serves the same `/duckchat/v1` surface |
| `DUCK_ALT_BASE` | `https://duckduckgo.com` | python client only: origin a gated attempt fails over to |
| `DUCK_API_URL` | `http://localhost:3000` | python CLI only: service the `--stream`/session flags talk to |
| `DUCK_API_KEY` | unset | python CLI only: `Authorization: Bearer` sent to that service |
| `DUCK_PROOF_CACHE` | `~/.cache/duck-web-api/proof.json` | python client only: where the proof is cached between invocations |
| `DUCK_NO_PROOF_CACHE` | unset | python client only: `1` disables reading and writing that cache |
| `DUCK_RETRY_BUDGET_S` | `240` | python client only: wall-clock cap on gate waits before giving up |
| `DUCK_CA_BUNDLE` | `$SSL_CERT_FILE` | python client only: CA file for egress proxies that intercept TLS |
| `DUCK_DEBUG` | unset | `1` logs `[duck]` body size, attempt status, error type and override code to stderr |
| `HTTPS_PROXY` | unset | egress proxy, `http://` or `socks5://` (also `DUCK_PROXY`). Must be **sticky** — see [Egress](#egress-the-real-constraint) |

Operational notes:

- The rate limiter, session store, and challenge cache are **in-process**. That
  is correct for a single container and wrong for serverless.
- The challenge proof is cached for 180 seconds and reused across sockets. A
  `418` kills that proof for good, so the retry spends a fresh mint on it; a
  `429` leaves the proof valid and is waited out. See
  [The gate](#the-gate-418-err_challenge).

---

## API reference

All request bodies are JSON. All timestamps are Unix milliseconds unless noted.

### `GET /health`

```json
{ "ok": true, "uptime": 12.34 }
```

Never requires auth. Use as the platform health check.

---

### `GET /v1/models`

Cached 5 minutes. Dual-shape: OpenAI clients read `id`/`object`/`owned_by`,
Anthropic clients read `type`/`display_name`.

```json
{
  "object": "list",
  "data": [
    {
      "id": "gpt-6-luna",
      "object": "model",
      "created": 0,
      "owned_by": "openai",
      "type": "model",
      "display_name": "GPT-6 Luna",
      "provider": "openai",
      "hasAccess": true,
      "webSearch": true,
      "imageGeneration": true,
      "supportsImageUpload": true,
      "supportedReasoningEffort": ["none", "low", "medium"],
      "accessTier": ["plus", "pro", "internal"],
      "tools": ["WebSearch", "GenerateImage"]
    }
  ]
}
```

`hasAccess: false` means the anonymous session receives
`404 ERR_MODEL_RESTRICTED` when calling that model. `/v1/models` lists what
upstream *advertises*, not what the anonymous tier can use.

---

### `GET /v1/usage`

```json
{
  "object": "usage",
  "blocked": false,
  "percentUsed": 0,
  "resetAt": "2026-12-02T00:00:00.000Z",
  "windows": []
}
```

When the daily window is exhausted upstream returns
`fixedCostWindowUsage.windows[].isBlocked = true`; the client surfaces
`blocked: true` and `/v1/chat` fails in ~1 second with
`429 daily quota exhausted (resets <ISO>)`. It deliberately does **not** spend
the retry budget on a quota that cannot clear.

---

### `POST /v1/chat` — native, buffered

```bash
curl -s http://localhost:3000/v1/chat \
  -H 'content-type: application/json' \
  -d '{
    "model": "gpt-5.4-mini",
    "messages": [{ "role": "user", "content": "say hi" }]
  }'
```

```json
{
  "object": "chat.completion",
  "model": "gpt-5.4-mini",
  "message": { "role": "assistant", "content": "Hi." }
}
```

Fields:

| field | type | meaning |
|---|---|---|
| `model` | string | any ID from `/v1/models`; defaults to `gpt-5.4-mini` |
| `messages` | array | `{role: "user" \| "assistant" \| "system", content: string}` |
| `stream` | bool | emit SSE instead of JSON |
| `sessionId` | string | replay stored history from `/v1/sessions` |
| `webSearch` | bool | enable upstream web search |
| `imageGeneration` | bool | enable upstream image generation |
| `canUseTools` | bool | forward upstream tool flag |
| `conversationId` | string | accepted, **no-op** upstream |

`conversationId` is intentionally inert: sending a truthy value in the body makes
upstream return `400`. Memory is achieved by replaying `messages`.

---

### `POST /v1/chat` — native, streaming

```bash
curl -N http://localhost:3000/v1/chat \
  -H 'content-type: application/json' \
  -d '{"model":"gpt-5.4-mini","stream":true,"messages":[{"role":"user","content":"count to 3"}]}'
```

```
data: {"delta":"1"}
data: {"delta":"\n"}
data: {"delta":"2"}
data: {"done":true,"sessionId":"<optional>"}
```

Image generation emits a dedicated event before completion:

```
data: {"image":{"mime":"image/jpeg","dataUrl":"data:image/jpeg;base64,/9j/4AAQ..."}}
```

Images are **inline** in the upstream SSE (`ui-component` event with
`data.b64Image`). There is no second fetch and no signed URL to expire.

---

### `POST /v1/chat/completions` — OpenAI-compatible

```bash
curl -s http://localhost:3000/v1/chat/completions \
  -H "authorization: Bearer $API_KEY" \
  -H 'content-type: application/json' \
  -d '{
    "model": "gpt-5.4-mini",
    "messages": [{ "role": "user", "content": "Read /etc/hostname" }],
    "tools": [{
      "type": "function",
      "function": {
        "name": "read_file",
        "description": "Read a file from disk",
        "parameters": {
          "type": "object",
          "properties": { "path": { "type": "string" } },
          "required": ["path"]
        }
      }
    }]
  }'
```

```json
{
  "id": "chatcmpl-33cc4b0e...",
  "object": "chat.completion",
  "created": 1796171141,
  "model": "gpt-5.4-mini",
  "choices": [{
    "index": 0,
    "message": {
      "role": "assistant",
      "content": null,
      "tool_calls": [{
        "id": "call_22ac471680d11a80923d098f",
        "type": "function",
        "function": { "name": "read_file", "arguments": "{\"path\":\"/etc/hostname\"}" }
      }]
    },
    "finish_reason": "tool_calls"
  }],
  "usage": { "prompt_tokens": 302, "completion_tokens": 17, "total_tokens": 319 }
}
```

Streaming emits standard `chat.completion.chunk` frames, then
`finish_reason`, then `data: [DONE]`:

```
data: {"id":"chatcmpl-...","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}
data: {"...","delta":{"content":"Reading"},"finish_reason":null}
data: {"...","delta":{"tool_calls":[{"index":0,"id":"call_...","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"/etc/hostname\"}"}}]},"finish_reason":null}
data: {"...","delta":{},"finish_reason":"tool_calls"}
data: [DONE]
```

`usage` is **estimated** (`ceil(chars / 4)`). Upstream returns no token counts.

Unsupported-but-accepted fields: `temperature`, `top_p`, `max_tokens`, `stop`,
`presence_penalty`, `frequency_penalty`, `seed`, `response_format`.
They are ignored, never rejected. Vision/image inputs are not supported.

---

### `POST /v1/messages` — Anthropic-compatible

```bash
curl -s http://localhost:3000/v1/messages \
  -H "x-api-key: $API_KEY" \
  -H 'content-type: application/json' \
  -d '{
    "model": "gpt-5.4-mini",
    "max_tokens": 256,
    "messages": [{ "role": "user", "content": "Read /etc/hostname" }],
    "tools": [{
      "name": "read_file",
      "description": "Read a file from disk",
      "input_schema": {
        "type": "object",
        "properties": { "path": { "type": "string" } },
        "required": ["path"]
      }
    }]
  }'
```

```json
{
  "id": "msg_2fd32a905b1ff58c759e5a74",
  "type": "message",
  "role": "assistant",
  "model": "gpt-5.4-mini",
  "content": [
    { "type": "tool_use", "id": "toolu_82df510c...", "name": "read_file",
      "input": { "path": "/etc/hostname" } }
  ],
  "stop_reason": "tool_use",
  "stop_sequence": null,
  "usage": { "input_tokens": 290, "output_tokens": 17 }
}
```

Streaming emits the real event sequence:

```
event: message_start
event: content_block_start     ({"type":"text","text":""})
event: content_block_delta     ({"type":"text_delta","text":"..."})
event: content_block_stop
event: content_block_start     ({"type":"tool_use","id":"toolu_...","name":"read_file","input":{}})
event: content_block_delta     ({"type":"input_json_delta","partial_json":"{\"path\":\"/etc/hostname\"}"})
event: content_block_stop
event: message_delta           ({"stop_reason":"tool_use"})
event: message_stop
```

`POST /v1/messages/count_tokens` returns `{"input_tokens": <estimate>}` for
clients that plan a context budget before long turns.

`GET /v1/chat/models` is an OpenAI-shaped alias for harnesses that probe it.

---

### Sessions

```bash
SID=$(curl -s -X POST localhost:3000/v1/sessions | jq -r .sessionId)

curl -s localhost:3000/v1/chat -H 'content-type: application/json' \
  -d "{\"model\":\"gpt-5.4-mini\",\"sessionId\":\"$SID\",
       \"messages\":[{\"role\":\"user\",\"content\":\"my name is Olivia\"}]}"

curl -s localhost:3000/v1/chat -H 'content-type: application/json' \
  -d "{\"model\":\"gpt-5.4-mini\",\"sessionId\":\"$SID\",
       \"messages\":[{\"role\":\"user\",\"content\":\"what is my name?\"}]}"

curl -s localhost:3000/v1/sessions/$SID     # messageCount + stored history
curl -s -X DELETE localhost:3000/v1/sessions/$SID
```

Sessions are process-local and lost on restart. Coding agents do not need them:
they resend full history on every request.

---

### Error shapes

| surface | body |
|---|---|
| native | `{"error":{"message":"...","type":"DuckError"}}` |
| OpenAI | `{"error":{"message":"...","type":"upstream_error"}}` |
| Anthropic | `{"type":"error","error":{"type":"api_error","message":"..."}}` |

Status codes are propagated from upstream (`400`, `404`, `418`, `429`, `5xx`)
and default to `502` on transport failure.

---

## Upstream integration

### The challenge

`/duckchat/v1/chat` is gated by a `x-vqd-hash-1` JSA challenge:

1. `GET https://duck.ai/` — read `data-version-tag` and `data-version-sha`, join
   them as `x-fe-version`.
2. `GET /duckchat/v1/status` with `x-vqd-accept: 1` — the `X-Vqd-Hash-1`
   response header is `base64(JS)`.
3. Execute that JS under **jsdom** with faked layout metrics
   (`offsetWidth/Height`, `scrollHeight`, `clientWidth/Height`,
   `getBoundingClientRect`) and forced `userAgent` / `appVersion` / `webdriver`.
4. SHA-256 each `client_hashes` entry → base64, enrich `meta`, emit compact JSON
   as base64.
5. Send the proof in `X-Vqd-Hash-1` on `POST /duckchat/v1/chat`.

**The proof is time-bound, not connection-bound (measured).** A proof minted by
one client was accepted by two other clients on fresh TCP connections, and the
same proof was accepted four times in a row. But a *rejected* proof never comes
back: after a `418`, replaying the same proof on new sockets and on the other
origin succeeded **0 times out of 8**, while a fresh mint of the same request
succeeded **3 out of 5**. So `418` is answered with a new handshake, `429` is
answered with patience — and every retry runs on a new socket pool.

### The gate (`418 ERR_CHALLENGE`)

`418` is not "the proof expired". The body is JSON, not SSE:

```json
{"action":"error","status":418,"type":"ERR_CHALLENGE","overrideCode":"d78d",
 "cd":{"cc":"duckchat","e":0,"er":null,"gk":"d4cd0dabcf4caa22ad92fab40844c786",
       "i":"3","iadb":1,"o":"<opaque token>","p":"<hash list, on some codes>"}}
```

Measured against the live endpoint from a residential IP:

| observation | result |
|---|---|
| 3 chat calls back-to-back | 4th and later return `429 ERR_RATE_LIMIT` |
| 6 chat calls with one proof, no pause | 5 × `200`, then `418` |
| that rejected proof replayed 20 s later | `418` — a rejected proof never recovers |
| rejected proof replayed on new sockets / other origin | `0 / 8` `200` |
| fresh mint immediately after a `418` | `3 / 5` `200`, rest `418` until the window decays |
| fresh mint per call, 4 s apart | ~50 % `418`, alternating with `200` |
| a single request after ~90-150 s of quiet | `200` |
| the same request from a clean IP | `200` immediately |

So the gate is **per source IP and time-based**, it clears in one to a few
minutes, and hammering it makes it last longer. A shared/CGNAT IP inherits other
users' pressure, which is the usual reason a single command fails on a fresh
machine. One correction to the folklore: a fresh challenge is not itself a
punishment — a `418` *requires* one, because the old proof is dead. What extends
the block is retrying without waiting.

`duckduckgo.com` fronts the same `/duckchat/v1` surface on different edge
infrastructure and answers while `duck.ai` is gating, so every retry alternates
origins before it spends a mint.

### Request body schema

```jsonc
{
  "model": "gpt-5.4-mini",
  "messages": [
    { "role": "user", "content": [{ "type": "text", "text": "hello" }] },
    // Assistant history MUST use parts, not a content string:
    { "role": "assistant", "content": "", "parts": [{ "type": "text", "text": "hi" }] }
  ],
  "canUseTools": false,
  "reasoningEffort": "none",
  "canUseApproxLocation": null,
  "canDelegateImageGeneration": null,
  "canShowGreeting": false
}
```

Verified upstream constraints:

| constraint | consequence |
|---|---|
| only `user` / `assistant` roles | `role:"system"` → `400 ERR_BAD_REQUEST` |
| assistant turns require `parts` | assistant `content` string → `400` |
| alternating roles | consecutive same-role turns → `400` |
| no `conversationId` in body | truthy value → `400` |
| no `webSearch` / `imageGeneration` in body | truthy value → `400` |
| tools travel in headers | `x-duckai-*` below |

### Tool headers

```http
x-duckai-continuation: resubmit-context
x-duckai-consent-purposes: user-location,web-search
x-duckai-tool-approval: web-search
x-duckai-client-tools: {"version":1,"capabilities":["WebSearch","SearchResults","RelatedSearchTerms"]}
```

Capabilities: `WebSearch`, `SearchResults`, `RelatedSearchTerms` for web search;
`GenerateImage` for image generation.

Do **not** send `x-duckai-response-id`: a random UUID returns `400`. Continuation
is not implemented server-side; history is replayed in the body instead.

### SSE parsing

Upstream frames are `data: {...}`. Text arrives as `{"message":"..."}` deltas.
Images arrive as a component event:

```json
{
  "role": "ui-component",
  "state": "data",
  "name": "generate-image",
  "toolName": "GenerateImage",
  "data": { "status": "success", "b64Image": "/9j/4AAQ..." }
}
```

MIME is sniffed from the base64 prefix (`/9j/` → JPEG, `iVBORw0KGgo` → PNG).

### Retry policy

Both clients share one policy: a gate is waited out before anything is re-solved.

| status | behaviour |
|---|---|
| `200` | stream |
| `418 ERR_CHALLENGE` | sleep (base 4 s, doubling, jittered, 60 s cap), drop the socket pool, alternate origin, **mint a fresh challenge** — a rejected proof is dead |
| `429 ERR_RATE_LIMIT` | sleep (base 12 s, doubling, jittered, 60 s cap), drop the socket pool, **keep the proof** — a throttle does not invalidate it |
| `400`, `404` | fail fast — client/request error, retrying cannot help |
| `ERR_INPUT_LIMIT`, `ERR_BAD_REQUEST`, `ERR_CONVERSATION_LIMIT`, `ERR_UNSUPPORTED_MODEL` (in an SSE frame or a JSON body) | fail fast as `permanent` |
| `5xx` / transport | retry with backoff; a local solver failure is `permanent` |
| quota blocked | fail fast as `permanent` |

Six attempts. The Python client also enforces a wall-clock budget
(`DUCK_RETRY_BUDGET_S`, default 240 s) so a long block surfaces as one clear
failure instead of a five-minute hang. A wait is normal on a shared IP, so the
CLI narrates it only under `DUCK_DEBUG=1` and otherwise leaves the spinner to
show progress:

```
[duck] attempt 1 status=418 type=ERR_CHALLENGE override=d78d
upstream challenge-gated (HTTP 418); retrying in 33s [4/6, 181s budget left]
```

The proof cache is what keeps that rare: `duck_client` writes its current proof
to `~/.cache/duck-web-api/proof.json` (mode 600) and the next CLI invocation
reuses it while it is inside its TTL, so a shell session costs one handshake
instead of one per command.

Everything that reaches the wire is bounded: the retry loop cannot mint faster
than once per 15 s, and every streamed response is kept alive with SSE comments
while a gate is being waited out.

---

## Tool-calling emulation

duck.ai models have **no native function calling**. The adapters synthesise it.

### Protocol

The system preamble describes the available commands and the exact output
format:

```
You are the command generator inside an autonomous coding agent.
To emit a command, output exactly one line and nothing else:
[[CMD: {"name":"<command_name>","arguments":{...}}]]
```

A concrete example is appended to the **final user turn**, because models weight
the last user message most heavily. Without that reinforcement, models answer
"I can't use tools" even when the preamble explains the format.

### Parsing

`toolBridge.parseToolCalls` scans for the sentinel, walks a balanced-brace JSON
object (string/escape aware), validates the closing `]]`, strips every span from
the visible content, and returns:

```js
{ content: "visible text", toolCalls: [{ id: "call_...", name, arguments: "{...}" }] }
```

The legacy `[[TOOL_CALL:` prefix is still accepted for older transcripts.

### Streaming safety

A model emitting a sentinel must never leak half of it to the client as text.
`SentinelFilter` holds back `maxPrefixLength - 1` characters, and once a prefix
is detected it stops emitting text entirely. Tool calls are then delivered in a
single valid delta at the end. Both adapters use it.

### Limits (read this before trusting it)

- Parsing is prompt-based. A model that ignores the protocol produces prose, not
  a tool call; the agent loop stalls on that turn.
- Multiple simultaneous calls are supported (one sentinel per line) but only the
  single-call path is covered by the test suite.
- Arguments are schema-validated by the *client agent*, not by this service.

---

## Coding-agent integration

### opencode

`~/.config/opencode/opencode.json`:

```json
{
  "provider": {
    "duck": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "duck.ai",
      "options": {
        "baseURL": "https://your-service.onrender.com/v1",
        "apiKey": "sk-your-key"
      },
      "models": {
        "gpt-5.4-mini": { "name": "duck gpt-5.4-mini", "tool_call": true }
      }
    }
  }
}
```

### Claude Code

```bash
export ANTHROPIC_BASE_URL=https://your-service.onrender.com   # no /v1
export ANTHROPIC_AUTH_TOKEN=sk-your-key
export ANTHROPIC_MODEL=gpt-5.4-mini
export ANTHROPIC_SMALL_FAST_MODEL=gpt-5.4-mini
claude
```

The SDK appends `/v1/messages` itself; adding `/v1` to the base URL produces 404.

### Codex

`~/.codex/config.toml`:

```toml
[model_providers.duck]
name = "duck.ai"
base_url = "https://your-service.onrender.com/v1"
env_key = "DUCK_API_KEY"
wire_api = "chat"
```

```bash
export DUCK_API_KEY=sk-your-key
codex -c model_provider=duck -c model=gpt-5.4-mini
```

### Cline / Continue / any OpenAI client

Base URL `.../v1`, API key = `API_KEY`, model = any ID from `/v1/models`.
Enable function calling / tools in the client.

### Model selection

| model | tools | web | image | notes |
|---|---|---|---|---|
| `gpt-5.4-mini` | yes | yes | yes | fastest, best sentinel compliance — default |
| `gpt-6-luna` | yes | yes | yes | stronger, slower |
| `claude-haiku-5-5` | yes | yes | no | Anthropic flavour |
| `tinfoil/gpt-oss-120b` | yes | yes | no | open weights |
| `tinfoil/gemma4-31b` | yes | yes | no | small |
| `mistral-small-2603` | no | no | no | text only, fails tool loops |
| `gpt-5.6-terra`, `gpt-5.6-sol`, `claude-sonnet-5-5`, `claude-opus-5-5` | — | — | — | gated: `404 ERR_MODEL_RESTRICTED` |

Unknown model names are mapped by family: `claude*` → `claude-haiku-5-5`,
`mistral*` → `mistral-small-2603`, everything else → `gpt-5.4-mini`.

---

## Deployment

### Render (blueprint)

`render.yaml` provisions a Node web service rooted at `server/`:

```yaml
services:
  - type: web
    name: duck-web-api
    runtime: node
    plan: free
    rootDir: server
    buildCommand: npm ci --omit=dev
    startCommand: node src/index.js
    healthCheckPath: /health
    envVars:
      - key: API_KEY
        generateValue: true
      - key: TRUST_PROXY
        value: "1"
```

Steps:

```bash
git init && git add -A && git commit -m "bilyabits-mrduck"
git remote add origin git@github.com:<you>/bilyabits-mrduck.git
git push -u origin main
```

Then Dashboard → **New → Blueprint** → select the repo. Render generates
`API_KEY`; copy it from the service environment.

Deploy from the CLI/API once the service exists:

```bash
export RENDER_API_KEY=rnd_...
export RENDER_SERVICE_ID=srv-...
./scripts/deploy-render.sh
```

The script triggers a deploy, polls until `live`, and exits non-zero on
`build_failed` / `update_failed`.

### Egress — the real constraint

The upstream CDN silently drops TCP SYNs from datacenter ranges. Measured with
`GET /diag/upstream` (API-key gated) from inside the container:

| origin | DNS | HTTPS GET to `duck.ai` |
|---|---|---|
| residential/mobile IP | ok | `200` in ~450 ms |
| InstaBox machine (Firecracker, 4 vCPU) | ok | **`200` in 37 ms** |
| Render, Oregon (GCP) | ok | `socket timeout` at 8 s |
| Render, Singapore (GCP) | ok | `socket timeout` at 8 s |
| Render, Oregon → `api.github.com` | ok | `200` in 238 ms |

InstaBox is the one datacenter host measured so far that the upstream CDN
answers. Its machines are Firecracker microVMs on hosts whose address space the
block does not cover — which is luck of the draw, not a guarantee, so
`/diag/upstream` on the deployed URL is still the first thing to check.

DNS resolves and general egress works, so this is a source-IP block, not a code
or network-stack fault. A blocked deployment still answers `/health` and rejects
bad keys with `401`; only calls that reach upstream hang.

Three ways to land on a working path:

1. **Tunnel to a residential origin** (verified). Run the server on a
   residential line or a phone and expose it with `cloudflared`; outbound
   requests keep the residential IP. `cloudflared tunnel --url http://localhost:3000`
   for a throwaway hostname, a named tunnel for a stable one.
2. **Egress proxy** (both transports verified). Set `HTTPS_PROXY` to a proxy
   with a **sticky session**; `makeAgent()` picks `https-proxy-agent` for
   `http://` and `socks-proxy-agent` for `socks5://`. Rotating exits break the
   challenge, because the proof is bound to the TCP connection that minted it.
   Verified against local stand-ins for each transport: 10 models listed and a
   chat round trip completed over 9 HTTP CONNECT tunnels and 12 SOCKS5 tunnels.
3. **A host that isn't blocked.** Proved for one provider: InstaBox machines
   answer `200` in 37 ms (see below). Every other host tried — Render, Fly,
   Hugging Face Spaces, HF Jobs — sits behind the block. Test any candidate in
   five minutes with `/diag/upstream?host=duck.ai` before committing to it.

Cloudflare Workers cannot run this service: the challenge solver needs a DOM
(jsdom), the free plan allows 10 ms CPU and 128 MB, and the proof requires a
connection the runtime does not let you pin.

### InstaBox (measured: upstream reachable)

The only host tested so far where the upstream CDN answers from a datacenter
address. A free InstaBox machine is 4 vCPU / 8 GiB / 20 GiB disk with 100 GiB of
egress a month, and it will publish a port as a real HTTPS URL.

```bash
INSTABOX_API_KEY=ibk_xxx ./scripts/deploy-instabox.mjs
# optional: API_KEY=sk-mine PORT=3000 IB_TEMPLATE=agent-browser
```

The script is Node, not the `instabox` CLI, because that CLI ships no
`android/arm64` build and this repo is developed on a phone. It reuses the first
machine it finds (starting it if it is paused), tars `server/` and sends it over
the exec `stdin` channel — which is capped at 1 MiB, so only the server tree
goes, as base64 — runs `npm ci --omit=dev`, `nohup`s the process, publishes the
port, then polls `/health` on the public URL until it answers.

Verified on a live `agent-browser` machine (hostname redacted):

| check | result |
|---|---|
| `GET /diag/upstream` | `{"get":{"status":200,"ms":37}}` |
| `GET /health` | `200` |
| `GET /v1/models` without a key | `401` |
| `POST /v1/chat/completions` | real upstream reply |
| tool call (`Bash`) | `finish_reason: "tool_calls"` with parsed arguments |
| `POST /v1/messages` | Anthropic envelope, `stop_reason: "end_turn"` |

Node on the `agent-browser` template is **22.23.3**, which is enough: `jsdom 31`
reaches `@exodus/bytes` 1.x, an ESM-only package, and `require(esm)` landed in
22.12. (The Dockerfile still pins Node 24 so the image has margin.)

What the free plan actually costs you, measured rather than read off the price
page:

| constraint | measured behaviour |
|---|---|
| 1 machine | one deployment per account, no staging pair |
| idle pause fixed at **30 min** | `PATCH` with any other value is `403 spec_not_allowed`. A machine that paused *itself* wakes on the next request and serves it — the request waits up to 45 s for the resume |
| a **manual** suspend stays down | the public URL answers `503` in ~1.1 s and does **not** wake it; only an explicit start brings it back |
| run capped at **120 min**, growing to 480 while in use | reaching the cap starts a cooldown: 5–20 min the first time, 60–75 the second, 120–135 after that |
| 100 GiB egress / month | not a practical limit for a JSON API; a streaming agent session is chatty |
| upload held to 50 Mbit/s after a ~512 MiB burst | applies to responses, not to requests |
| the URL embeds the machine id | stable for the life of the machine, not a name you own |

#### Uptime on the free plan

The deploy script started the server with `nohup`, so nothing brought it back
after a reboot, a crash, or a platform power-cycle. That was the first fragility.
The second was the run cap. Both are handled on the machine itself:

```bash
# on the box, as root
sudo APP_DIR=/data/home/app ./install-systemd.sh
```

`scripts/install-systemd.sh` installs `duck-api.service` (`Restart=always`,
enabled at boot, environment in `/etc/duck-api.env` at mode 600) and
`duck-watchdog.timer`, a loopback health check, a run-age line, and the dispatch
described below, every ten minutes. Measured on a hard stop and start, started from
outside and then left completely alone:

```
stop=202    stopped after ~3s
start=202   23:05:56
           API back after 11s (attempt 2)
state running  runStartedAt 2026-12-03T23:06:03Z  maxRun 120  cooldown None
```

Eleven seconds, nothing running on the phone, nothing running on any other host.
Both units are enabled, so the same is true of a reboot and of a power-cycle.

**The run cap is the one thing that needs an off-box trigger, and that is the whole
job the phone was doing.** Two measurements decide the design, both taken on this
machine:

```
# 15 h 26 m up, nothing running but the API, no external traffic:
load average: 0.00, 0.00, 0.00        # every process at 0.0% CPU
state running   autoSuspendedAt: None  maxRunMinutes: 480
```

The idle pause — the thing that ends a run for free, on any plan — **did not fire
once**. Not at 30 minutes, not in fifteen hours. So "leave it alone and the
platform resets it for you" is not true on the `agent-browser` template, and the
run simply grew 120 → 480 until it hit the cap at `07:20:10`, took a ~14-minute
cooldown, and was resumed by the platform at `07:20:32` (`desiredState: running`).

That matters because the cooldown **escalates**: 5 minutes plus 0–15 at random,
then 60–75, then 120–135, and the count only resets when a run starts two hours
after the last cooldown ended. A machine that always ends its runs at the cap never
gets that gap. Left alone it degrades to two-hour outages every eight hours.

The machine cannot fix this from the inside. All three were tried against the live
API:

| attempt | result |
|---|---|
| `POST /v1/machines/{id}/restart` | `404` — the CLI's `restart` is stop+start client-side |
| `POST /start` on a running machine | `202`, and `runStartedAt` does not move |
| `POST /wake` after a manual suspend | refused; a manual suspend is not undone by wake |

So the reset has to be requested from off-box, and the machine is perfectly capable
of *asking*. `duck-watchdog.timer` reads the run age every ten minutes and, at
`cap − 25`, dispatches the `uptime.yml` workflow on the private ops repo; the runner does
the suspend → start. Measured end to end, machine-initiated:

```
[2026-12-04T15:03:09Z] running 15 min of 120 (cycle at 10)
[2026-12-04T15:03:09Z] at the deadline: dispatching emeraldgod3v3/bilyabits-mrduck-ops uptime.yml
[2026-12-04T15:03:10Z] dispatch 204
        run 47360503042 started 15:03:10
[2026-12-04T15:03:28Z] cycling: suspend -> start (run clock reset, no cooldown owed)
[2026-12-04T15:03:34Z] public url: HTTP 200 in 419 ms

state running  runStartedAt 2026-12-04T15:03:33Z  maxRun 120  cooldown expired
```

23 seconds from trigger to serving again, about 5 of them unavailable, and
`runtime.processesPreserved: true` so the Node process and its warm challenge proof
come back instead of cold-booting. No phone, no scheduler account, no extra
service: the timer lives on the machine and the runner is GitHub's.

The workflow is `workflow_dispatch` only, on purpose — a `schedule:` trigger was
measured dead on both accounts this repo has lived on (the workflow reports
`active` and produces zero scheduled runs; a manual dispatch goes green in twenty
seconds). The dispatch token is a `gh auth token` with `workflow` scope, stored in
`/etc/duck-api.env` at mode 600; re-run `gh auth token` if it is ever revoked.

The same reset is exposed on demand:

```
POST /uptime/cycle            dispatch the workflow, return 202 immediately
POST /uptime/cycle {"dryRun": true}   same dispatch, runner checks secrets only
```

With `GH_REPO` + `GH_TOKEN` set, the endpoint dispatches the runner and returns
`202 {"dispatched": true, ...}`; the runner owns the suspend → start. It will
**not** cycle its own machine: a self-suspend answers the request that asked for
it, so the process is gone before it can send the start. Measured, not theorised —
the old version returned `502` to the caller, the public URL answered `503` twelve
times in a row, and only a manual `POST /start` recovered it.

For a caller on a *different* host, pass `{machine, ibKey}` (or configure
`INSTABOX_MACHINE` / `INSTABOX_API_KEY`) and the endpoint does read → suspend →
wait → start → verify directly, refusing when the target is itself.

One correction worth keeping: **a pure HTTP pinger is worse than nothing.** Pings
count as use, so a pinger keeps the run alive and pushes it toward the cap without
ever resetting it — measured at 405.6 of 480 minutes after six and a half hours of
10-minute pings. A keepalive has to cycle, not ping.

Nothing here changes the free-plan settings (both are refused), shortens a cooldown
already running, or survives a security lock (`cooldownReason: abuse_*`).

InstaBox remains the best *proof* host and the best debugging host — the upstream
block is absent, which makes it the only place a datacenter deployment has
actually completed a model call.

### Fly.io (Machines)

Fly runs the Dockerfile as-is, charges per second, and has no free tier since
October 2024 (new orgs get a ~$1 / 7-day trial, card required). What it buys is
a real container, scale-to-suspend, and a region next door to you.

```bash
FLY_API_TOKEN=... ./scripts/deploy-fly.sh
# optional: HTTPS_PROXY=http://user:pass@host:port  REGION=sin
```

Cost of the config in `fly.toml` (shared-cpu-1x, 1 GB, always-on, `iad` rates —
Singapore is a few percent higher):

| line | rate |
|---|---|
| compute, `shared-cpu-1x` 1 GB | ~$6.70 / mo |
| compute, same size **suspended** when idle | rootfs only, ~$0.15 / GB / mo |
| egress | ~$0.02 / GB |
| volumes | $0.15 / GB / mo (none needed here) |

`auto_stop_machines = "suspend"` matters more than the price: the challenge
proof and sessions are process-local, and a suspend/resume keeps them instead of
paying for a fresh handshake on every cold start.

**Egress is still the wall.** Fly Machines sit in datacenters, and the upstream
CDN drops SYNs from datacenter ranges — same result as Render and the same
result as a Hugging Face Space. Fly adds one thing the others do not: a
WireGuard mesh, so the Machine can route outbound traffic through a peer you
control. That peer has to be residential for the upstream to answer, which makes
it equivalent to the tunnel below, just with more moving parts.

### Hugging Face Spaces (Docker)

A Space is a Docker host with a public hostname, a free CPU tier of 2 vCPU /
16 GB RAM, and no build minutes to pay for. The free tier is more generous than
Render's free plan and the extra memory matters: jsdom plus the challenge solver
is the peak-allocation path in this service.

```bash
HF_TOKEN=hf_xxx ./scripts/deploy-hf.sh
# optional: HF_SPACE=my-space API_KEY=sk-mine HTTPS_PROXY=http://user:pass@host:port
```

The script builds `dist-hf/` (Space README with its frontmatter, `Dockerfile`,
`server/`), creates the Space if it is missing, force-pushes the tree, then sets
`API_KEY` (and `HTTPS_PROXY` when given) as Space secrets. Re-running it
redeploys; the Space repo is derived state, so its history is replaced each time.

What is different on Spaces:

| Constraint | Consequence |
|---|---|
| the app must listen on `app_port` | `Dockerfile` sets `PORT=7860` and `app_port: 7860` in the Space README |
| the README must carry `sdk:` / `app_port:` frontmatter | the Space ships `space/README.md`, never the GitHub README |
| env is not part of the git tree | `API_KEY` / `HTTPS_PROXY` are pushed through `/api/spaces/{id}/secrets` |
| container runs as uid 1000 | the image creates `app` (uid 1000) and drops to it |
| free CPU tier sleeps when idle | first request after a sleep pays a ~30 s cold start |
| filesystem is ephemeral | nothing persists; sessions and the challenge cache are process-local, which is already the design |

Egress is the same wall as Render: Spaces run on AWS, and DuckDuckGo drops SYNs
from datacenter ranges. `/diag/upstream` on the Space is the honest test —
`200` means the host is usable, `socket timeout` means it needs `HTTPS_PROXY`
with a sticky residential session. The container itself will boot and serve
`/health` either way.

### Docker

```bash
docker build -t bilyabits-mrduck .
docker run --rm -p 7860:7860 -e API_KEY=sk-local bilyabits-mrduck
# override the port for a non-Spaces host:
docker run --rm -p 3000:3000 -e PORT=3000 -e API_KEY=sk-local bilyabits-mrduck
```

The image is `node:24-alpine`, installs production dependencies only, exposes
`7860` by default (the Spaces convention), and runs as a non-root user.

### Production checklist

- [ ] `API_KEY` set (otherwise anyone can drain the shared quota).
- [ ] `TRUST_PROXY=1` behind a proxy, so rate limiting sees real client IPs.
- [ ] `RATE_LIMIT_PER_MIN` lowered (agents burst; 10–20 is realistic).
- [ ] One instance only — sessions and the challenge cache are process-local.
- [ ] Health check pointed at `/health`.
- [ ] Persistent disk not required; nothing is written to disk.

---

## Testing

Both suites run against the **live upstream** — there are no mocks.

### Protocol suite (36 assertions)

```bash
cd server
API_KEY=dev-key PORT=3000 npm start &
API_KEY=dev-key BASE_URL=http://127.0.0.1:3000 npm run test:agents
```

Coverage:

| section | assertions |
|---|---|
| auth + health | 3 |
| OpenAI model listing | 3 |
| OpenAI plain chat | 5 |
| OpenAI tool call (buffered) | 5 |
| OpenAI tool call (streamed) | 5 |
| Anthropic plain messages | 5 |
| Anthropic `tool_use` (buffered) | 5 |
| Anthropic `tool_use` (streamed) | 6 |

Last full run: **36 passed, 0 failed**.

### Gate handling (offline)

The retry policy has its own suite on both sides — a scripted upstream that
answers `418`/`429` and then `200`, so the behaviour is asserted without
touching the network or the per-IP budget:

```bash
cd server && node --test test/gate.test.js      # 6 tests
cd server && node --test test/uptime.test.js    # 6 tests
cd python && python3 -m unittest test_retry -v  # 10 tests
cd python && python3 -m unittest test_cli -v    # 7 tests
cd python && python3 -m unittest test_proof_cache -v  # 5 tests
```

`test/uptime.test.js` pins the run-reset endpoint: it dispatches a workflow rather
than suspending the machine it runs on, refuses a self-cycle with `409`, reports a
refused dispatch instead of swallowing it, and only does read → suspend → start
when the target is a different machine.

`test_retry.py` and `test/gate.test.js` pin the ordering that fixes the `418`
failure mode: *wait → drop the pool →
mint on a `418` / keep the proof on a `429` → post*, plus fail-fast on input
errors. `test_cli.py` pins the CLI's routing instead: `--stream` through the
service, the silent direct fallback when the service is down, the hard failure
when a session needs a service that is not there, and that service errors
surface instead of printing an empty answer. `test_proof_cache.py` pins the
cross-process proof reuse: a recent proof is used without a handshake, an
expired one is not, and the cache file is written private and can be disabled.

### Vendor SDK proof

```bash
cd server
npm i --no-save openai @anthropic-ai/sdk
API_KEY=dev-key BASE_URL=http://127.0.0.1:3000 npm run test:sdk
```

What it proves, in order:

1. `openai.models.list()` parses the listing.
2. `openai.chat.completions.create({ stream: true, tools })` yields a valid
   `tool_calls` delta with parseable arguments.
3. A `role:"tool"` result round-trips and the model answers from it.
4. `anthropic.messages.create({ tools })` yields a `tool_use` block with
   `stop_reason: "tool_use"`.
5. A `tool_result` block round-trips through `messages.stream()`.

Last run: **all five passed**.

### Model probing

```bash
cd server
node tools/sweep-models.js            # every advertised model
node tools/probe-models.js gpt-6-luna # specific IDs
```

### Known-flaky upstream behaviour

- `418 ERR_CHALLENGE` is a per-IP cooldown, not proof expiry — but it does kill
  the proof in hand: a rejected proof replayed `0 / 8` times across sockets and
  origins. A fresh mint clears it immediately about `3 / 5` of the time, and the
  rest of the block decays over 90-150 s of quiet. `429 ERR_RATE_LIMIT` is the
  same budget, shorter window, and leaves the proof valid.
- Daily quota is per-IP; `/v1/usage` is the source of truth.

---

## Design decisions

**Tools in headers, not the body.** The web bundle shows the tool capability
negotiation in `x-duckai-*` headers. Truthy `webSearch` / `imageGeneration` in
the body return `400`.

**Replay history instead of a conversation ID.** `conversationId` is rejected
when truthy; the durable continuation API is not replicated. Sessions in this
service simply resend `messages`, which is also what agents do natively.

**New pool per attempt, new proof per `418`.** The proof itself is reusable
across sockets (measured), but a *rejected* proof is dead — replaying it on new
sockets or the other origin never worked (`0 / 8`). So every attempt gets a
fresh socket pool, a `418` spends a new mint, and a `429` keeps the proof it
already holds while it waits. Origins alternate on every gate, because
`duckduckgo.com` sits on different edges.

**Fail fast on `400`/`404` and on the upstream `ERR_*` input classes.** Retrying
a malformed request burns budget and time. Only `418`, `429`, and `5xx` are
retryable.

**Quota errors are `permanent`.** A blocked daily window cannot clear within a
backoff window. Surfacing it in ~1 s beats 90 s of pointless retries.

**Sentinel protocol over JSON mode.** Upstream has no function calling and no
guaranteed JSON mode. A line-oriented sentinel is the most parseable format a
plain chat model will actually emit, and it survives prose around it.

**Reinforce the protocol on the last user turn.** Models systematically refuse
("I can't use tools") when the instruction only appears in a system preamble.
The final-turn example is load-bearing, not decoration.

**Normalise messages in one place.** `toDuckMessages` (adapters) and `toParts`
(native client) enforce the same upstream schema: no `system` role, `parts` for
assistant history, merged consecutive roles. This was derived from three
separate `400`s, each reproducible.

---

## Failure modes and troubleshooting

| symptom | cause | fix |
|---|---|---|
| `418 ERR_CHALLENGE` repeatedly | per-IP cooldown; the IP is shared (CGNAT, VPN, a busy host) and the proof in hand was rejected | the client drops the pool, alternates origin, mints a fresh challenge with a short doubling wait and rides it out; if it still fails, wait a minute, or set a **sticky** `HTTPS_PROXY` |
| every call stalls for minutes then succeeds | the gate is being waited out, not hung | expected; `DUCK_DEBUG=1` shows each attempt, `DUCK_RETRY_BUDGET_S` caps it |
| `400 ERR_BAD_REQUEST` on multi-turn | assistant turn sent as `content` string, or consecutive same-role turns | use `parts`, merge roles (already handled) |
| `400` with `role:"system"` | upstream rejects system turns | fold into the first user turn |
| `404 ERR_MODEL_RESTRICTED` | model advertised but gated | pick a model with `hasAccess: true` |
| `429 daily quota exhausted` | per-IP daily window spent | wait for `resetAt` from `/v1/usage` |
| blank reply in CLI without `--stream` | server returns JSON, not SSE | fixed: buffered branch reads `message.content` |
| model replies "I can't use tools" | protocol missing from final user turn | fixed: `injectToolDirective` |
| agent stalls after a tool result | 400 from assistant-history schema | fixed: `parts` normalisation |
| Claude Code 404 | `ANTHROPIC_BASE_URL` includes `/v1` | drop the suffix |
| `zsh: no such event` | shell history expansion on `!` or `?` | single-quote prompts |
| image prompt returns text | model didn't call the tool | phrase it explicitly: "Generate an image of ..." |

---

## Limitations

- **Unofficial.** No SLA, no contract, no stability guarantee. Upstream schema
  changes will break this; the Python client exists to diagnose them quickly.
- **Quota.** The anonymous tier is per-IP and small. Coding agents are the
  highest-consumption workload possible; a real session can exhaust the daily
  window in under an hour.
- **No native tool calling.** Emulation is reliable on `gpt-5.4-mini` and
  `gpt-6-luna`, but it is probabilistic by construction.
- **No vision input**, no JSON mode, no exact token accounting.
- **Single process.** Sessions, rate limiting, and the proof cache do not
  survive restarts or scale horizontally.
- **Context ceiling** is undocumented; long agent histories will truncate.
- **Terms of service.** This is an unofficial client for a consumer product.
  Use it for personal/private work; redistributing it as a paid service is both
  against upstream terms and technically fragile.

---

## Roadmap

- [ ] Redis-backed sessions and rate limiting for multi-instance deploys.
- [ ] Streaming tool-call deltas incrementally instead of at end-of-turn.
- [ ] `response_format: json_object` via prompt-level JSON enforcement.
- [ ] Vision input passthrough (upstream supports image upload on some models).
- [ ] Metrics endpoint (latency, retry counts, quota state).
- [ ] Docker Compose with an optional Redis sidecar.
- [ ] CI: run `test:agents` against a mocked upstream, `test:sdk` on a schedule.

---

## License

MIT. See [LICENSE](LICENSE).

Not affiliated with DuckDuckGo. "DuckDuckGo", "duck.ai", and model names are
trademarks of their respective owners. Use at your own discretion and within
upstream terms.
