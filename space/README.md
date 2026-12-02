---
title: duck-web-api
emoji: 🦆
colorFrom: yellow
colorTo: gray
sdk: docker
app_port: 7860
pinned: false
license: mit
short_description: OpenAI + Anthropic compatible API backed by duck.ai
---

# duck-web-api — Hugging Face Space

OpenAI- and Anthropic-compatible HTTP surfaces over DuckDuckGo AI Chat (`duck.ai`),
with client-side emulation of `webSearch` and `imageGeneration`.

Source, architecture notes and the full API reference live on GitHub:
<https://github.com/carljohnvillavito/bilyabits-mrduck>

## Endpoints

| Method | Path | Notes |
|---|---|---|
| `GET` | `/health` | liveness, no auth |
| `GET` | `/v1/models` | dual-shape body (OpenAI `data` + Anthropic `has_more`) |
| `POST` | `/v1/chat/completions` | OpenAI chat, streaming + tools |
| `POST` | `/v1/messages` | Anthropic Messages, streaming + `tool_use` |
| `POST` | `/v1/images/generations` | image generation |
| `GET` | `/v1/usage` | per-process request/token counters |
| `GET` | `/diag/upstream` | authenticated reachability probe |

Auth: `Authorization: Bearer <API_KEY>` or `x-api-key: <API_KEY>`.
`/health` and `/diag/upstream` are the only unauthenticated/monitoring paths.

## Variables and secrets

Set these in **Settings → Variables and secrets** for this Space:

| Name | Kind | Purpose |
|---|---|---|
| `API_KEY` | secret | required; the bearer token clients send |
| `DUCK_MAX_PROMPT_CHARS` | variable | upstream prompt ceiling, default `19000` |
| `DUCK_MAX_SYSTEM_CHARS` | variable | system-prompt share of the ceiling, default `5000` |
| `HTTPS_PROXY` | secret | sticky residential egress, `http://user:pass@host:port` |
| `DUCK_PROXY` | secret | same, but accepts `socks5://` too |
| `RATE_LIMIT_PER_MIN` | variable | per-key request budget, default `60` |

`HTTPS_PROXY` / `DUCK_PROXY` must be a **sticky** session: the `x-vqd-hash-1`
proof is bound to the TCP connection that minted it, so a rotating proxy returns
`418 ERR_CHALLENGE` on every request.

## Egress caveat

DuckDuckGo's edge drops TCP SYNs from datacenter address ranges. Render (GCP
oregon and singapore) and this Space (AWS) are both datacenter egress, so
`/diag/upstream` will report `socket timeout` unless a residential proxy is
configured. The container runs fine; the upstream call is what fails. Verify with:

```bash
curl -s "https://<space-subdomain>.hf.space/diag/upstream"
```

## Notes

- The Space sleeps after inactivity on the free CPU tier; the first request
  after a sleep pays a ~30 s cold start.
- Free CPU basic gives 2 vCPU / 16 GB RAM, which is more headroom than the
  Render free plan and comfortably covers jsdom.
- Filesystem is ephemeral. Nothing is persisted between restarts.
