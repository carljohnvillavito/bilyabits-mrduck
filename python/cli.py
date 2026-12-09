import argparse
import base64
import json
import sys
import threading
import itertools
import time
import select
import os

from duck_client import DuckClient, DuckError

_EXT = {"image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp"}


def save_image(img: dict, outdir: str, idx: int) -> str:
    """Write a base64 image part to disk and return the path."""
    ext = _EXT.get(img.get("mime", "image/jpeg"), "jpg")
    os.makedirs(outdir, exist_ok=True)
    path = os.path.join(outdir, f"duck_{int(time.time() * 1000)}_{idx}.{ext}")
    with open(path, "wb") as f:
        f.write(base64.b64decode(img["b64"]))
    print(f"[image saved: {path}]", file=sys.stderr)
    return path


def loading_animation(stop_event):
    """TTY spinner on stderr, so it can never overwrite the answer on stdout."""
    if not sys.stderr.isatty():
        # Non-interactive: emit nothing rather than carriage-return noise.
        stop_event.wait()
        return
    frames = itertools.cycle(["|", "/", "-", "\\"])
    dot_cycle = itertools.cycle(["", ".", "..", "..."])
    while not stop_event.is_set():
        sys.stderr.write(f"\r {next(frames)} Working on it{next(dot_cycle)}    ")
        sys.stderr.flush()
        stop_event.wait(0.1)
    sys.stderr.write("\r\033[K")
    sys.stderr.flush()


class Spinner:
    """Start/stop guard so the animation is fully dead before the answer writes."""

    def __init__(self):
        self._stop = threading.Event()
        self._thread = None
        self._lock = threading.Lock()

    def start(self):
        with self._lock:
            if self._thread and self._thread.is_alive():
                return
            self._stop.clear()
            self._thread = threading.Thread(
                target=loading_animation, args=(self._stop,), daemon=True
            )
            self._thread.start()

    def stop(self):
        with self._lock:
            self._stop.set()
            t = self._thread
        if t:
            t.join(timeout=2)
        with self._lock:
            self._thread = None


def stream_to_stdout(chunks, spinner):
    """Print a stream, stopping the spinner before the first byte of answer."""
    got = False
    try:
        for chunk in chunks:
            if not got:
                spinner.stop()
                got = True
            sys.stdout.write(chunk)
            sys.stdout.flush()
    finally:
        if not got:
            spinner.stop()
    sys.stdout.write("\n")
    sys.stdout.flush()


def server_headers() -> dict:
    """Auth header for the local service, when it is configured with a key."""
    return {"Authorization": f"Bearer {API_TOKEN}"} if API_TOKEN else {}


class ServerUnreachable(RuntimeError):
    """The local service could not be reached at all, so nothing was printed."""


def run(args: argparse.Namespace) -> int:
    client = DuckClient()
    spinner = Spinner()
    start_spinner = spinner.start
    stop_spinner = spinner.stop

    try:
        if args.cmd == "models":
            print(json.dumps(client.models(), indent=2))
            return 0

        # Session handling via local server
        session_id = None
        if args.session_id:
            session_id = args.session_id
        elif args.session_start:
            import httpx
            r = httpx.post(
                f"{API_URL}/v1/sessions", json={}, timeout=30, headers=server_headers()
            )
            if r.status_code == 201:
                session_id = r.json().get("sessionId")
                print(f"session: {session_id}", file=sys.stderr)
            else:
                print(f"session error: {r.status_code}", file=sys.stderr)
                return 1

        messages: list[dict] = []
        if args.system:
            messages.append({"role": "system", "content": args.system})
        messages.append({"role": "user", "content": args.prompt})

        # Build chat options
        outdir = args.out
        saved: list[str] = []
        counter = {"n": 0}

        def on_image(img):
            counter["n"] += 1
            saved.append(save_image(img, outdir, counter["n"]))

        def on_retry(msg):
            # Gate waits are normal on a shared IP and the spinner already shows
            # work in progress, so the narration is diagnostic: DUCK_DEBUG=1.
            if os.environ.get("DUCK_DEBUG") != "1":
                return
            # The spinner owns the same line on a TTY; clear it first so the
            # reason is readable, then let the spinner reclaim the line.
            if sys.stderr.isatty():
                sys.stderr.write("\r\033[K")
            print(msg, file=sys.stderr, flush=True)

        chat_options = {
            "conversationId": args.conversation_id,
            "webSearch": args.web_search,
            "imageGeneration": args.image_generation,
            "canUseTools": args.can_use_tools,
            "onImage": on_image,
            "onRetry": on_retry,
        }

        # The local service is the only thing that understands sessions, and
        # `--stream` asks for its SSE transport. Without it the CLI talks to
        # duck.ai itself, which always streams anyway — so both invocations
        # stream, one through the service and one directly.
        via_server = bool(session_id) or args.stream
        server_body = {
            "model": args.model,
            "messages": messages,
            "sessionId": session_id,
            "stream": args.stream,
            "conversationId": args.conversation_id,
            "webSearch": args.web_search,
            "imageGeneration": args.image_generation,
            "canUseTools": args.can_use_tools,
        }

        def call_server() -> None:
            """Run the request through the local service; raise if it is down."""
            import httpx

            headers = server_headers()

            if args.json:
                start_spinner()
                try:
                    r = httpx.post(
                        f"{API_URL}/v1/chat", json=server_body, timeout=240, headers=headers
                    )
                except httpx.TransportError as e:
                    raise ServerUnreachable(str(e)) from e
                finally:
                    stop_spinner()
                data = r.json()
                # Save inline images, then strip base64 to keep output readable
                for i, im in enumerate(data.get("images", []) or []):
                    save_image(im, outdir, i + 1)
                    im.pop("b64", None)
                    im.pop("dataUrl", None)
                print(json.dumps(data, indent=2))
                return

            if not args.stream:
                start_spinner()
                try:
                    r = httpx.post(
                        f"{API_URL}/v1/chat", json=server_body, timeout=240, headers=headers
                    )
                except httpx.TransportError as e:
                    raise ServerUnreachable(str(e)) from e
                finally:
                    stop_spinner()
                data = r.json()
                if "error" in data:
                    raise DuckError((data.get("error") or {}).get("message", "request failed"), permanent=True)
                for im in data.get("images", []) or []:
                    counter["n"] += 1
                    save_image(im, outdir, counter["n"])
                sys.stdout.write((data.get("message") or {}).get("content", ""))
                sys.stdout.write("\n")
                sys.stdout.flush()
                return

            printed = False
            start_spinner()
            try:
                with httpx.stream(
                    "POST", f"{API_URL}/v1/chat", json=server_body, timeout=240, headers=headers
                ) as r:
                    for line in r.iter_lines():
                        # Keepalive frames are SSE comments, not payload.
                        if not line.startswith("data:"):
                            continue
                        raw = line[5:].strip()
                        if raw == "[DONE]":
                            break
                        try:
                            ev = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        if "delta" in ev:
                            if not printed:
                                stop_spinner()
                                printed = True
                            sys.stdout.write(ev["delta"])
                            sys.stdout.flush()
                        elif "error" in ev:
                            stop_spinner()
                            raise DuckError(str(ev["error"]))
                        elif "image" in ev:
                            im = ev["image"]
                            url = im.get("dataUrl", "")
                            if url.startswith("data:"):
                                counter["n"] += 1
                                save_image(
                                    {"b64": url.split(",", 1)[1], "mime": im.get("mime", "image/jpeg")},
                                    outdir,
                                    counter["n"],
                                )
            except httpx.TransportError as e:
                # Failing to reach the service is recoverable; dying mid-stream
                # after output started is not — retrying there would duplicate it.
                if not printed:
                    raise ServerUnreachable(str(e)) from e
                raise
            finally:
                stop_spinner()
            print()

        if via_server:
            try:
                call_server()
                return 0
            except ServerUnreachable as e:
                if session_id:
                    print(
                        f"duck error: session {session_id} needs the local service at {API_URL} ({e})",
                        file=sys.stderr,
                    )
                    return 1
                # No service is the normal case for a phone or a fresh clone, so
                # the fallback is silent; DUCK_DEBUG=1 is what shows the reason.
                if os.environ.get("DUCK_DEBUG") == "1":
                    print(
                        f"[duck] {API_URL} unreachable ({e}); using the direct stream",
                        file=sys.stderr,
                    )

        # Direct duck.ai call: no session state, same streamed output.
        if args.json:
            images: list[dict] = []
            chat_options["onImage"] = lambda im: (images.append(im), on_image(im))
            start_spinner()
            text = client.chat(args.model, messages, options=chat_options)
            stop_spinner()
            print(json.dumps({
                "model": args.model,
                "message": text,
                "images": [{"mime": im["mime"], "b64_len": len(im["b64"])} for im in images],
            }, indent=2))
        else:
            start_spinner()
            stream_to_stdout(
                client.stream(args.model, messages, options=chat_options), spinner
            )

        return 0
    except DuckError as e:
        stop_spinner()
        print(f"duck error: {e}", file=sys.stderr)
        return 1
    except Exception as e:
        stop_spinner()
        print(f"error: {e}", file=sys.stderr)
        return 1
    finally:
        client.close()


# Overridable so the same command works against the deployed service.
API_URL = os.environ.get("DUCK_API_URL", "http://localhost:3000").rstrip("/")
API_TOKEN = os.environ.get("DUCK_API_KEY", "")

def single_dash_aliases(parser: argparse.ArgumentParser) -> dict:
    """Map `-long-name` to `--long-name`.

    People type `-help`, `-web-search`, `-json` for long options. argparse only
    accepts the double-dash spelling, so the attempt dies as an unknown option
    and dumps usage. Collect every long option from the root parser and every
    subparser, then rewrite the matching tokens before parsing.
    """
    names: set[str] = set()
    stack = [parser]
    while stack:
        p = stack.pop()
        for action in p._actions:
            names.update(o for o in action.option_strings if o.startswith("--"))
            if isinstance(action, argparse._SubParsersAction):
                stack.extend(action.choices.values())
    return {name[1:]: name for name in names}


def build_parser(show_examples: bool | None = None) -> argparse.ArgumentParser:
    """The full CLI surface. `-h` is the only manual this ships, so every flag
    carries its description, its default, and what it needs to work.

    The worked examples and environment table are long, so they are opt-in with
    `-all`: a plain `-h` stays a readable list of flags.
    """
    if show_examples is None:
        show_examples = any(a in ("-all", "--all") for a in sys.argv[1:])

    class Formatter(
        argparse.RawDescriptionHelpFormatter, argparse.ArgumentDefaultsHelpFormatter
    ):
        """Show defaults only where they carry information.

        `(default: False)` on every flag is noise, and a `None` default says
        nothing the description does not; real values (model, out dir) stay.
        """

        def _get_help_string(self, action):
            text = action.help or ""
            boolean = isinstance(action, (argparse._StoreTrueAction, argparse._StoreFalseAction))
            if boolean or action.default is None or action.default is argparse.SUPPRESS:
                return text
            return super()._get_help_string(action)

    epilog = """\
examples:
  duck models
  duck chat "explain the TCP handshake in 3 lines"
  duck chat "summarise today's F1 news" --web-search --stream
  duck chat "draw a rubber duck in sunglasses" --image-generation --out ~/pics
  duck chat "hi" --session-start                  # prints a session id to stderr
  duck chat "and then?" --session-id <id>         # continues it, memory included
  duck chat "say ok" --json                       # one JSON document, no text

environment:
  DUCK_MODEL             default model when -m is omitted
  DUCK_BASE              upstream origin (default https://duck.ai)
  DUCK_ALT_BASE          origin to fail over to on a gate (default https://duckduckgo.com)
  DUCK_RETRY_BUDGET_S    wall-clock cap on gate waits (default 240)
  DUCK_PROOF_CACHE       proof cache path (default ~/.cache/duck-web-api/proof.json)
  DUCK_NO_PROOF_CACHE    1 disables the proof cache
  DUCK_CA_BUNDLE         CA file for a TLS-intercepting proxy
  DUCK_DEBUG             1 narrates attempts, gates, and the server fallback
  DUCK_API_URL           service used by --stream and sessions (default http://localhost:3000)
  DUCK_API_KEY           bearer token sent to that service
  HTTPS_PROXY            egress proxy, http:// or socks5://; must be sticky
"""

    parser = argparse.ArgumentParser(
        prog="duck",
        description="Duck.ai from the terminal: models, chat, tools, images, sessions.",
        epilog=epilog if show_examples else None,
        formatter_class=Formatter,
    )
    parser.add_argument(
        "--all",
        action="store_true",
        help="also print worked examples and the environment variables",
    )
    sub = parser.add_subparsers(dest="cmd", required=True, metavar="{models,chat}")

    models = sub.add_parser(
        "models",
        help="list the models upstream advertises",
        description="Print every model with its provider, capability flags, and access tier.",
        epilog=epilog if show_examples else None,
        formatter_class=Formatter,
    )
    models.add_argument(
        "--all",
        action="store_true",
        help="also print worked examples and the environment variables",
    )

    c = sub.add_parser(
        "chat",
        help="send one prompt to a model",
        description="Send one prompt and print the answer. Streams by default; "
        "use --json for the whole document.",
        epilog=epilog if show_examples else None,
        formatter_class=Formatter,
    )
    c.add_argument(
        "--all",
        action="store_true",
        help="also print worked examples and the environment variables",
    )

    c.add_argument("prompt", metavar="PROMPT", help="the prompt to send")
    c.add_argument(
        "-m",
        "--model",
        metavar="MODEL",
        default=os.environ.get("DUCK_MODEL", "gpt-5.4-mini"),
        help="model id, as listed by `duck models`",
    )
    c.add_argument(
        "-s",
        "--system",
        metavar="TEXT",
        default=None,
        help="system instructions; folded into the first user turn because upstream rejects role:system",
    )

    c.add_argument("--web-search", action="store_true", help="enable the upstream web search tool")
    c.add_argument(
        "--image-generation", action="store_true", help="enable the upstream image generation tool"
    )
    c.add_argument(
        "--can-use-tools",
        action="store_true",
        help="set canUseTools in the request body; the tool headers work without it",
    )

    c.add_argument(
        "--json",
        action="store_true",
        help="print one JSON document (model, message, images) instead of text",
    )
    c.add_argument(
        "--stream",
        action="store_true",
        help="stream through the service at DUCK_API_URL, falling back to a direct stream when it is down",
    )
    c.add_argument(
        "--out",
        metavar="DIR",
        default=".",
        help="directory for generated images",
    )

    c.add_argument(
        "--session-start",
        action="store_true",
        help="create a session on the service and print its id to stderr",
    )
    c.add_argument(
        "--session-id",
        metavar="ID",
        type=str,
        help="continue an existing session by id",
    )
    c.add_argument(
        "--conversation-id",
        metavar="ID",
        type=str,
        help="tag the call with a conversation id; history is resent, not stored upstream",
    )

    return parser


def main() -> None:
    p = build_parser()
    aliases = single_dash_aliases(p)
    argv = [aliases.get(a, a) if not a.startswith("--") else a for a in sys.argv[1:]]
    args = p.parse_args(argv)
    try:
        sys.exit(run(args))
    except KeyboardInterrupt:
        sys.exit(130)


if __name__ == "__main__":
    main()
