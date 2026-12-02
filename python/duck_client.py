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
import tempfile
import threading
import time

import httpx

HERE = os.path.dirname(os.path.abspath(__file__))
BASE = "https://duck.ai"
UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36"
)

# The solver writes a temp file per call; keep concurrent solves from colliding.
_SOLVE_LOCK = threading.Lock()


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
    def __init__(self, ua: str = UA, timeout: float = 90.0):
        self.ua = ua
        self.timeout = timeout
        self.http = httpx.Client(
            timeout=timeout,
            follow_redirects=True,
            headers={"User-Agent": ua, "Accept-Language": "en-US,en;q=0.9"},
        )
        self.fe_version = ""
        self.jsa = ""
        # Challenge proof is valid for a window; cache it so a conversation
        # costs one handshake instead of three requests per message.
        self._proof = None
        self._proof_ts = 0.0
        self._proof_ttl = 180.0

    def _get_proof(self, force: bool = False) -> str:
        if not force and self._proof and (time.time() - self._proof_ts) < self._proof_ttl:
            return self._proof
        self.bootstrap()
        self.jsa = self.build_proof(self.solve(self.fetch_challenge()))
        self._proof = self.jsa
        self._proof_ts = time.time()
        return self.jsa

    def usage(self) -> dict:
        """Daily free-quota state from the status endpoint."""
        return parse_quota(self._status_text()) or {"blocked": False}

    def _status_text(self) -> str:
        r = self.http.get(
            BASE + "/duckchat/v1/status",
            headers={"x-vqd-accept": "1", "x-fe-version": self.fe_version},
        )
        return r.text

    def bootstrap(self) -> "DuckClient":
        r = self.http.get(BASE + "/")
        r.raise_for_status()
        tag = re.search(r'data-version-tag="([^"]*)"', r.text)
        sha = re.search(r'data-version-sha="([^"]*)"', r.text)
        self.fe_version = f"{tag.group(1) if tag else 'dev'}-{sha.group(1) if sha else 'hash'}"
        return self

    def fetch_challenge(self) -> str:
        r = self.http.get(
            BASE + "/duckchat/v1/status",
            headers={
                "x-vqd-accept": "1",
                "Cache-Control": "no-store",
                "x-fe-version": self.fe_version,
                "Origin": BASE,
                "Referer": BASE + "/",
            },
        )
        raw = r.headers.get("x-vqd-hash-1")
        if not raw:
            quota = parse_quota(r.text)
            if quota and quota.get("blocked"):
                raise DuckError(f"daily quota exhausted (resets {quota.get('resetAt')})", 429, True)
            # 200 without a challenge header is a transient soft-block; treat as
            # retryable (418) so the caller refreshes instead of failing hard.
            code = 418 if r.status_code == 200 else r.status_code
            raise DuckError(f"no challenge (HTTP {r.status_code}): {r.text[:200]}", code)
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
            raise DuckError(f"challenge runner failed: {out.stderr[:400]}")
        result = json.loads(out.stdout)
        if "__error" in result:
            raise DuckError(f"challenge error: {result['__error'][:400]}")
        return result

    def build_proof(self, solved: dict) -> str:
        proof = dict(solved)
        proof["client_hashes"] = [sha256_b64(x) for x in solved["client_hashes"]]
        meta = dict(solved.get("meta") or {})
        meta.update(
            {
                "origin": BASE,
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
            BASE + "/duckchat/v1/status",
            headers={"x-vqd-accept": "1", "x-fe-version": self.fe_version, "Origin": BASE, "Referer": BASE + "/"},
        )
        raw = r.headers.get("x-vqd-hash-1")
        headers = {"x-fe-version": self.fe_version, "Origin": BASE, "Referer": BASE + "/"}
        if raw:
            headers["X-Vqd-Hash-1"] = raw
        mr = self.http.get(BASE + "/duckchat/v1/models", headers=headers)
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
            "Origin": BASE,
            "Referer": BASE + "/",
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

    def stream(self, model: str, messages: list[dict], options: dict | None = None, retries: int = 4):
        """Yield text deltas from the SSE stream, refreshing the challenge on 418."""
        opts = options or {}
        on_image = opts.get("onImage")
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
        last, status = "", None
        force = False
        for attempt in range(retries):
            try:
                self.jsa = self._get_proof(force)
                force = False
                with self.http.stream(
                    "POST",
                    BASE + "/duckchat/v1/chat",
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
                                raise DuckError(ev.get("status") or ev.get("type") or "duck error")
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
                    last = r.read().decode("utf-8", "replace")[:200]
                if status not in (418, 429) and (status is None or status < 500):
                    # 404/403 = model gated for this session; retrying won't help.
                    raise DuckError(f"chat {status}: {last}", status=status)
                # 418 = challenge expired; refresh the proof before the next try.
                force = status == 418
            except DuckError as e:
                st = getattr(e, "status", None)
                # Quota exhaustion is permanent until reset: fail fast, no backoff.
                if getattr(e, "permanent", False):
                    raise
                # Non-retryable (e.g. 404 gated) fails fast; 418/429/5xx retry.
                if st is not None and st not in (418, 429) and st < 500:
                    raise
                status, last = st, str(e)[:200]
                force = st == 418
            # duck.ai throttles by IP with a cooldown. 429 needs a long wait so
            # the window clears; other retryables back off shorter, with jitter.
            base = 15.0 if status == 429 else 3.0
            time.sleep(min(base * (2 ** attempt) + random.uniform(0, 1.5), 90.0))
        raise DuckError(f"chat failed after {retries} attempts: {last}", status=status)

    def chat(self, model: str, messages: list[dict], options: dict | None = None, retries: int = 4) -> str:
        return "".join(self.stream(model, messages, options, retries=retries))

    def close(self) -> None:
        self.http.close()
