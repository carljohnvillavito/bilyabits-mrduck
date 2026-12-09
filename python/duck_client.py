"""Duck.ai scraper client.

Handshake (mirrors the web app):
  1. GET  https://duck.ai/                      -> data-version-tag/sha => x-fe-version
  2. GET  /duckchat/v1/status (x-vqd-accept:1)  -> X-Vqd-Hash-1 = base64(JS challenge)
  3. run the challenge JS under jsdom (node)    -> {server_hashes, client_hashes, meta}
  4. X-Vqd-Hash-1 = base64(JSON(..., client_hashes = sha256(raw) b64))
  5. POST /duckchat/v1/chat                     -> SSE stream of the answer
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import random
import re
import subprocess
import sys
import tempfile
import threading
import time

import httpx

HERE = os.path.dirname(os.path.abspath(__file__))
BASE = "https://duck.ai"
ALT_BASE = "https://duckduckgo.com"
# A proof lives ~3 minutes and is not bound to its process, so the CLI reuses
# one across invocations instead of paying a handshake per command.
PROOF_CACHE = os.path.expanduser(
    os.environ.get("DUCK_PROOF_CACHE") or "~/.cache/duck-web-api/proof.json"
)
UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36"
)

# The solver writes a temp file per call; keep concurrent solves from colliding.
_SOLVE_LOCK = threading.Lock()

DEBUG = os.environ.get("DUCK_DEBUG") == "1"


def debug(*args) -> None:
    if DEBUG:
        print("[duck]", *args, file=sys.stderr, flush=True)


# Deterministic upstream rejections: the same payload fails the same way, so
# retrying only burns quota and wall-clock time.
INPUT_ERRORS = {
    "ERR_INPUT_LIMIT",
    "ERR_BAD_REQUEST",
    "ERR_UNSUPPORTED_MODEL",
    "ERR_CONVERSATION_LIMIT",
}

# 418 ERR_CHALLENGE and 429 ERR_RATE_LIMIT are different gates. Measured: after
# a 418, *replaying the same proof never works* (0/8 across origins and sockets)
# while a fresh mint does often enough to converge, so 418 is answered with a new
# challenge and a short pause. A 429 is a real throttle — the proof is still good
# there, so the wait is long and no handshake is spent.
GATE_BASE_WAIT = {418: 4.0, 429: 12.0}


class DuckError(RuntimeError):
    def __init__(self, message: str, status: int | None = None, permanent: bool = False):
        super().__init__(message)
        self.status = status
        self.permanent = permanent


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def sha256_b64(text: str) -> str:
    return b64(hashlib.sha256(text.encode()).digest())


def b64_json(obj) -> str:
    return b64(json.dumps(obj, separators=(",", ":")).encode())


def to_parts(messages: list[dict]) -> list[dict]:
    """Normalize messages into duck.ai's wire form.

    - system/developer folds into a user turn (upstream 400s on role:system)
    - assistant history must be {content: "", parts: [...]}; a plain content
      string on an assistant turn is rejected with 400 ERR_BAD_REQUEST
    """
    out = []
    for m in messages:
        role = "user" if m["role"] in ("system", "developer") else m["role"]
        content = m["content"]
        if role == "assistant":
            if isinstance(content, str):
                parts = [{"type": "text", "text": content}]
            else:
                parts = [
                    {"type": "text", "text": (b if isinstance(b, str) else b.get("text", ""))}
                    for b in content
                ]
            out.append({"role": role, "content": "", "parts": parts})
            continue
        if isinstance(content, str):
            content = [{"type": "text", "text": content}]
        out.append({"role": role, "content": content})
    return out


def sniff_image_mime(b64: str) -> str:
    if b64.startswith("/9j/"):
        return "image/jpeg"
    if b64.startswith("iVBORw0KGgo"):
        return "image/png"
    if b64.startswith("R0lGOD"):
        return "image/gif"
    if b64.startswith("UklGR"):
        return "image/webp"
    return "image/jpeg"


def error_info(text: str) -> tuple[str | None, str | None]:
    """Pull (type, overrideCode) out of an upstream JSON error body.

    A gated request answers HTTP 418/429 with
    `{"action":"error","status":418,"type":"ERR_CHALLENGE","overrideCode":"d78d",...}`
    instead of an SSE frame, so the type has to be read from the body to tell a
    cooldown apart from a payload the server will never accept.
    """
    try:
        data = json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return None, None
    if not isinstance(data, dict):
        return None, None
    return data.get("type"), data.get("overrideCode")


def parse_quota(text: str) -> dict | None:
    """Parse status body's fixedCostWindowUsage into a quota verdict."""
    try:
        data = json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return None
    windows = ((data or {}).get("fixedCostWindowUsage") or {}).get("windows") or []
    for w in windows:
        if w and (w.get("isBlocked") or w.get("percentUsed", 0) >= 100):
            return {
                "blocked": True,
                "resetAt": w.get("resetAt"),
                "percentUsed": w.get("percentUsed"),
                "windows": windows,
            }
    return {"blocked": False, "windows": windows}


class DuckClient:
    def __init__(self, ua: str = UA, timeout: float = 90.0, base: str | None = None):
        self.ua = ua
        self.timeout = timeout
        # duckduckgo.com fronts the identical /duckchat/v1 surface on different
        # edge infrastructure. When one origin gates this IP the other often
        # still answers, so the client can fail over between them.
        self.base = (base or os.environ.get("DUCK_BASE") or BASE).rstrip("/")
        self.alt_base = (os.environ.get("DUCK_ALT_BASE") or ALT_BASE).rstrip("/")
        self.http = self._new_http()
        self.fe_version = ""
        self.jsa = ""
        # Challenge proof is valid for a window; cache it so a conversation
        # costs one handshake instead of three requests per message.
        self._proof = None
        self._proof_ts = 0.0
        self._proof_ttl = 180.0
        # The proof is cached for a window so a conversation costs one handshake
        # instead of three requests per message. The floor is only a guard for
        # proactive refreshes; a proof the server rejected is always re-minted.
        self._mint_floor = 15.0
        self._last_mint = 0.0
        self._load_cached_proof()

    def _load_cached_proof(self) -> None:
        """Reuse a proof from a previous process.

        The proof is time-bound, not connection-bound or process-bound
        (measured), and minting is the call that attracts the gate. A CLI
        invocation therefore costs a handshake at most once per TTL instead of
        once per command.
        """
        if os.environ.get("DUCK_NO_PROOF_CACHE") == "1":
            return
        try:
            with open(PROOF_CACHE, "r", encoding="utf-8") as f:
                cached = json.load(f)
            proof = cached.get("proof")
            ts = float(cached.get("ts") or 0.0)
        except (OSError, ValueError, TypeError):
            return
        if not isinstance(proof, str) or not proof:
            return
        if 0 <= time.time() - ts < self._proof_ttl:
            self._proof = proof
            self._proof_ts = ts
            self.jsa = proof
            debug(f"reused cached proof ({time.time() - ts:.0f}s old)")

    def _save_cached_proof(self) -> None:
        if os.environ.get("DUCK_NO_PROOF_CACHE") == "1":
            return
        try:
            os.makedirs(os.path.dirname(PROOF_CACHE), mode=0o700, exist_ok=True)
            tmp = PROOF_CACHE + ".tmp"
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump({"proof": self._proof, "ts": self._proof_ts}, f)
            os.replace(tmp, PROOF_CACHE)
        except OSError:
            # A cache that cannot be written is a slower client, not a broken one.
            pass

    def _new_http(self):
        # Hosts behind a TLS-intercepting egress proxy need that proxy's CA; the
        # node service takes it as NODE_EXTRA_CA_CERTS, python as DUCK_CA_BUNDLE.
        ca = os.environ.get("DUCK_CA_BUNDLE") or os.environ.get("SSL_CERT_FILE")
        return httpx.Client(
            timeout=self.timeout,
            follow_redirects=True,
            verify=ca or True,
            headers={"User-Agent": self.ua, "Accept-Language": "en-US,en;q=0.9"},
        )

    def _reset(self, keep_proof: bool = False) -> None:
        """Drop the connection pool.

        The gate is enforced per connection + per IP: replaying any proof down
        sockets the server already marked keeps them marked. New sockets are the
        only thing that clears the per-connection half of that.

        `keep_proof` reuses the current proof on the new sockets, which is right
        for a `429` (a throttle leaves the proof valid) and wrong for a `418`
        (the server rejected that proof; replaying it measured 0 successes).
        """
        try:
            self.http.close()
        except Exception:
            pass
        self.http = self._new_http()
        if not keep_proof:
            self._proof = None
            self._proof_ts = 0.0

    def _get_proof(self, force: bool = False) -> str:
        now = time.time()
        age = now - self._proof_ts
        # `force` means "the server rejected this proof". A stale-but-young
        # proof is not worth replaying on a 418 (measured: never accepted), so
        # the callers clear it before forcing; this floor only gates proactive
        # refresh from a caller that still holds a live proof.
        if self._proof and age < self._proof_ttl and (not force or age < self._mint_floor):
            return self._proof
        self.bootstrap()
        self.jsa = self.build_proof(self.solve(self.fetch_challenge()))
        self._proof = self.jsa
        self._proof_ts = time.time()
        self._last_mint = self._proof_ts
        self._save_cached_proof()
        return self.jsa

    def usage(self) -> dict:
        """Daily free-quota state from the status endpoint."""
        return parse_quota(self._status_text()) or {"blocked": False}

    def _status_text(self) -> str:
        r = self.http.get(
            self.base + "/duckchat/v1/status",
            headers={"x-vqd-accept": "1", "x-fe-version": self.fe_version},
        )
        return r.text

    def bootstrap(self) -> "DuckClient":
        r = self.http.get(self.base + "/")
        r.raise_for_status()
        tag = re.search(r'data-version-tag="([^"]*)"', r.text)
        sha = re.search(r'data-version-sha="([^"]*)"', r.text)
        self.fe_version = f"{tag.group(1) if tag else 'dev'}-{sha.group(1) if sha else 'hash'}"
        return self

    def fetch_challenge(self) -> str:
        r = self.http.get(
            self.base + "/duckchat/v1/status",
            headers={
                "x-vqd-accept": "1",
                "Cache-Control": "no-store",
                "x-fe-version": self.fe_version,
                "Origin": self.base,
                "Referer": self.base + "/",
            },
        )
        raw = r.headers.get("x-vqd-hash-1")
        if not raw:
            quota = parse_quota(r.text)
            if quota and quota.get("blocked"):
                raise DuckError(f"daily quota exhausted (resets {quota.get('resetAt')})", 429, True)
            etype, override = error_info(r.text)
            # 200 without a challenge header is a transient soft-block; treat as
            # retryable (418) so the caller cools down instead of failing hard.
            code = 418 if r.status_code == 200 else r.status_code
            detail = f" type={etype}" if etype else ""
            detail += f" override={override}" if override else ""
            raise DuckError(f"no challenge (HTTP {r.status_code}{detail}): {r.text[:200]}", code)
        return base64.b64decode(raw + "=" * (-len(raw) % 4)).decode("utf-8", "replace")

    def solve(self, js_source: str) -> dict:
        with _SOLVE_LOCK:
            with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as f:
                f.write(js_source)
                path = f.name
            try:
                out = subprocess.run(
                    ["node", os.path.join(HERE, "solve_challenge.js"), path, self.ua],
                    capture_output=True,
                    text=True,
                    timeout=120,
                )
            finally:
                os.unlink(path)
        if out.returncode != 0 or not out.stdout.strip():
            # Local solver failure (missing node module, jsdom crash). It is
            # deterministic — retrying the same process cannot fix it.
            raise DuckError(f"challenge runner failed: {out.stderr[:400]}", permanent=True)
        result = json.loads(out.stdout)
        if "__error" in result:
            raise DuckError(f"challenge error: {result['__error'][:400]}", permanent=True)
        return result

    def build_proof(self, solved: dict) -> str:
        proof = dict(solved)
        proof["client_hashes"] = [sha256_b64(x) for x in solved["client_hashes"]]
        meta = dict(solved.get("meta") or {})
        meta.update(
            {
                "origin": self.base,
                "stack": (
                    "Error\nat l (https://duck.ai/dist/duckai-dist/entry.duckai.js:2:2129171)\n"
                    "at async https://duck.ai/dist/duckai-dist/entry.duckai.js:2:1859809"
                ),
                "duration": "58",
            }
        )
        proof["meta"] = meta
        return b64_json(proof)

    def models(self) -> list[dict]:
        """Model list. The endpoint accepts the raw challenge header."""
        self.bootstrap()
        raw = None
        r = self.http.get(
            self.base + "/duckchat/v1/status",
            headers={"x-vqd-accept": "1", "x-fe-version": self.fe_version, "Origin": self.base, "Referer": self.base + "/"},
        )
        raw = r.headers.get("x-vqd-hash-1")
        headers = {"x-fe-version": self.fe_version, "Origin": self.base, "Referer": self.base + "/"}
        if raw:
            headers["X-Vqd-Hash-1"] = raw
        mr = self.http.get(self.base + "/duckchat/v1/models", headers=headers)
        mr.raise_for_status()
        data = mr.json()
        if not isinstance(data, list):
            data = data.get("models") or data.get("data") or []
        out = []
        for m in data:
            if isinstance(m, str):
                out.append({"id": m})
            elif isinstance(m, dict):
                mid = m.get("model") or m.get("id") or m.get("name")
                if not mid:
                    out.append({"id": None, "raw": m})
                    continue
                tools = m.get("supportedTools") or []
                out.append(
                    {
                        "id": mid,
                        "name": m.get("name"),
                        "provider": m.get("provider"),
                        "supportsImageUpload": m.get("supportsImageUpload") is True,
                        "supportedReasoningEffort": m.get("supportedReasoningEffort") or [],
                        "accessTier": m.get("accessTier") or [],
                        "hasAccess": m.get("entityHasAccess") is not False,
                        "webSearch": "WebSearch" in tools,
                        "imageGeneration": "GenerateImage" in tools,
                        "tools": tools,
                    }
                )
        return out

    def _chat_headers(self, tools: dict | None = None) -> dict:
        tools = tools or {}
        h = {
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
            "Origin": self.base,
            "Referer": self.base + "/",
            "x-fe-version": self.fe_version,
            "x-fe-signals": b64_json(
                {
                    "start": int(time.time() * 1000),
                    "events": [{"name": "action", "delta": 1200, "trusted": True}],
                    "end": 1500,
                }
            ),
            "X-Vqd-Hash-1": self.jsa,
        }
        # Tools are enabled via headers, not the request body (per duck.ai
        # bundle). Experimental: upstream may still reject.
        web = tools.get("webSearch", False)
        img = tools.get("imageGeneration", False)
        if web or img:
            purposes = ["user-location"]
            caps = []
            if img:
                purposes.append("image-generation")
                caps.append("GenerateImage")
            if web:
                purposes.append("web-search")
                caps.extend(["WebSearch", "SearchResults", "RelatedSearchTerms"])
            h["x-duckai-continuation"] = "resubmit-context"
            h["x-duckai-consent-purposes"] = ",".join(purposes)
            h["x-duckai-tool-approval"] = "web-search" if web else "image-generation"
            h["x-duckai-client-tools"] = json.dumps({"version": 1, "capabilities": caps})
        return h

    def stream(self, model: str, messages: list[dict], options: dict | None = None, retries: int = 6):
        """Yield text deltas from the SSE stream, waiting out upstream gates.

        418/429 are cooldowns, not proof expiry. The order matters: sleep, drop
        the socket pool, *then* re-handshake. Solving the challenge while still
        inside the penalty window re-arms the penalty, which is how a single
        gated request used to burn all four attempts in under thirty seconds.
        """
        opts = options or {}
        on_image = opts.get("onImage")
        on_retry = opts.get("onRetry")
        body = {
            "model": model,
            "messages": to_parts(messages),
            "canUseTools": bool(opts.get("canUseTools", False)),
            "reasoningEffort": "none",
            "canUseApproxLocation": None,
            "canDelegateImageGeneration": None,
            "canShowGreeting": False,
        }
        # duck.ai's chat body accepts only model + messages (+ canUseTools bool).
        # conversationId / webSearch / imageGeneration are NOT body fields -
        # truthy values return 400. Tools go in headers; memory resends history.
        payload = json.dumps(body)
        debug(f"body={len(payload)}B msgs={len(messages)} model={model} "
              f"tools=web:{bool(opts.get('webSearch'))}/img:{bool(opts.get('imageGeneration'))}")
        last, status = "", None
        # Proof is minted on entry, so the first attempt never pays a handshake
        # it does not need; refreshes happen only after a gate has been waited out.
        refresh = True
        budget = float(os.environ.get("DUCK_RETRY_BUDGET_S", "240"))
        waited = 0.0
        gate_streak = 0
        for attempt in range(retries):
            try:
                self.jsa = self._get_proof(refresh)
                refresh = False
                with self.http.stream(
                    "POST",
                    self.base + "/duckchat/v1/chat",
                    headers=self._chat_headers(
                        {"webSearch": opts.get("webSearch"), "imageGeneration": opts.get("imageGeneration")}
                    ),
                    content=payload,
                ) as r:
                    if r.status_code == 200:
                        for line in r.iter_lines():
                            if not line or not line.startswith("data:"):
                                continue
                            chunk = line[5:].strip()
                            if chunk == "[DONE]":
                                return
                            try:
                                ev = json.loads(chunk)
                            except json.JSONDecodeError:
                                continue
                            if ev.get("action") == "error":
                                etype = ev.get("type") or "ERR_UPSTREAM"
                                estatus = ev.get("status") if isinstance(ev.get("status"), int) else None
                                raise DuckError(
                                    f"{etype}{': ' + ev['message'] if ev.get('message') else ''}",
                                    estatus,
                                    etype in INPUT_ERRORS or estatus in (400, 404, 413),
                                )
                            data = ev.get("data")
                            if isinstance(data, dict) and isinstance(data.get("b64Image"), str) and data["b64Image"]:
                                if on_image:
                                    on_image(
                                        {
                                            "b64": data["b64Image"],
                                            "mime": sniff_image_mime(data["b64Image"]),
                                            "title": data.get("title"),
                                            "toolCallId": ev.get("toolCallId"),
                                        }
                                    )
                                continue
                            msg = ev.get("message")
                            if isinstance(msg, str) and msg:
                                yield msg
                        return
                    status = r.status_code
                    raw = r.read().decode("utf-8", "replace")
                    last = raw[:400]
                    etype, override = error_info(raw)
                    debug(f"attempt {attempt + 1} status={status} type={etype} override={override}")
                    if etype in INPUT_ERRORS:
                        raise DuckError(f"{etype}: {raw[:200]}", status, True)
                    if status not in (418, 429) and status < 500:
                        # 404/403 = model gated for this session; retrying won't help.
                        raise DuckError(f"chat {status}: {last}", status=status)
                # Gate: wait it out first, refresh the proof afterwards.
                refresh = status in (418, 429)
            except DuckError as e:
                st = getattr(e, "status", None)
                # Quota exhaustion is permanent until reset: fail fast, no backoff.
                if getattr(e, "permanent", False):
                    raise
                # Non-retryable (e.g. 404 gated) fails fast; 418/429/5xx retry.
                if st is not None and st not in (418, 429) and st < 500:
                    raise
                status, last = st, str(e)[:400]
                debug(f"attempt {attempt + 1} error={last[:160]}")
                refresh = st in (418, 429)
            except httpx.HTTPError as e:
                # Timeouts and dropped sockets are transport-level: the proof is
                # still valid, so keep it and retry on fresh connections.
                status = None
                last = f"transport error: {type(e).__name__}: {e}"[:400]
                debug(f"attempt {attempt + 1} {last}")
                self._reset()
                refresh = True
            if attempt == retries - 1:
                break
            # duck.ai throttles by IP with a cooldown. 429 needs a long wait so
            # the window clears; 418 backs off slower than a plain 5xx but still
            # climbs. Jitter keeps two clients from re-syncing on the same edge.
            base = GATE_BASE_WAIT.get(status, 3.0)
            wait = min(base * (2 ** attempt) + random.uniform(0, 2.0), 90.0)
            if waited + wait > budget:
                debug(f"retry budget {budget:.0f}s spent after {waited:.0f}s")
                break
            debug(f"waiting {wait:.1f}s before attempt {attempt + 2}")
            if on_retry:
                if status is None:
                    reason = "transport error"
                elif status == 429:
                    reason = "rate-limited"
                else:
                    reason = "challenge-gated"
                on_retry(f"upstream {reason} (HTTP {status or 'no response'}); retrying in "
                         f"{wait:.0f}s [{attempt + 2}/{retries}, {budget - waited - wait:.0f}s budget left]")
            time.sleep(wait)
            waited += wait
            if status in (418, 429):
                gate_streak += 1
                # Different edges answer differently; switching costs nothing.
                if self.base != self.alt_base:
                    self.base, self.alt_base = self.alt_base, self.base
                    debug(f"failing over to {self.base}")
                if status == 418:
                    # A rejected challenge stays rejected on every socket and
                    # origin. Only a new mint can clear it.
                    self._reset()
                    refresh = True
                else:
                    # Throttled, not challenged: the proof is still valid, so
                    # wait it out without spending a handshake.
                    self._reset(keep_proof=True)
                    refresh = False
        hint = ""
        if status in (418, 429):
            hint = " (upstream is gating this IP; wait a minute and retry)"
        raise DuckError(f"chat failed after {attempt + 1} attempts: {last}{hint}", status=status)

    def chat(self, model: str, messages: list[dict], options: dict | None = None, retries: int = 6) -> str:
        return "".join(self.stream(model, messages, options, retries=retries))

    def close(self) -> None:
        self.http.close()
