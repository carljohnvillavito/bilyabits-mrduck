"""Routing tests for the CLI: local service, direct call, and the fallback.

`--stream` means "stream through the local service". Without that service the
command still has to answer, so it falls back to the direct duck.ai stream and
says so on stderr. With a session id there is nothing to fall back to — the
service owns the session store — so that case fails loudly instead of silently
dropping context.

None of these touch the network: DuckClient is replaced and httpx is patched.
"""

import argparse
import contextlib
import io
import unittest
from unittest import mock

import httpx

import cli


class FakeDuck:
    """Stands in for DuckClient; records the options it was handed."""

    last: "FakeDuck | None" = None

    def __init__(self, *args, **kwargs):
        self.options = None
        FakeDuck.last = self

    def stream(self, model, messages, options=None, retries=6):
        self.options = options or {}
        yield "ok"

    def chat(self, model, messages, options=None, retries=6):
        self.options = options or {}
        return "ok"

    def close(self):
        pass


class FakeStream:
    """Minimal stand-in for httpx.stream's context manager."""

    def __init__(self, lines):
        self._lines = lines

    def __enter__(self):
        return self

    def __iter__(self):
        return iter(self._lines)

    def iter_lines(self):
        return iter(self._lines)

    def __exit__(self, *exc):
        return False


def args(**over):
    base = dict(
        cmd="chat",
        prompt="say ok",
        model="gpt-6-luna",
        system=None,
        json=False,
        stream=False,
        session_start=False,
        session_id=None,
        conversation_id=None,
        web_search=False,
        image_generation=False,
        can_use_tools=False,
        out=".",
    )
    base.update(over)
    return argparse.Namespace(**base)


class RoutingTest(unittest.TestCase):
    def run_cli(self, namespace):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(cli, "DuckClient", FakeDuck):
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = cli.run(namespace)
        return code, out.getvalue(), err.getvalue()

    def test_stream_falls_back_when_the_service_is_down(self):
        boom = mock.Mock(side_effect=httpx.ConnectError("Connection refused"))
        with mock.patch.object(httpx, "stream", boom):
            code, out, err = self.run_cli(args(stream=True, web_search=True))
        self.assertEqual(code, 0)
        self.assertEqual(out.strip(), "ok")
        # A missing service is normal, not an error: no noise on stderr.
        self.assertEqual(err, "")
        # The fallback is still the real request, options intact.
        self.assertIs(FakeDuck.last.options.get("webSearch"), True)

    def test_fallback_reason_appears_only_in_debug(self):
        boom = mock.Mock(side_effect=httpx.ConnectError("Connection refused"))
        with mock.patch.object(httpx, "stream", boom), \
             mock.patch.dict("os.environ", {"DUCK_DEBUG": "1"}):
            code, out, err = self.run_cli(args(stream=True))
        self.assertEqual(code, 0)
        self.assertEqual(out.strip(), "ok")
        self.assertIn("unreachable", err)
        self.assertIn("direct stream", err)

    def test_session_needs_the_service(self):
        boom = mock.Mock(side_effect=httpx.ConnectError("Connection refused"))
        with mock.patch.object(httpx, "stream", boom):
            code, out, err = self.run_cli(args(stream=True, session_id="s1"))
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("session s1 needs the local service", err)
        self.assertNotIn("unreachable", err)

    def test_stream_travels_through_the_service_when_up(self):
        lines = [
            ": keepalive",
            "",
            'data: {"delta": "o"}',
            'data: {"delta": "k"}',
            "data: [DONE]",
        ]
        stream = mock.Mock(return_value=FakeStream(lines))
        with mock.patch.object(httpx, "stream", stream):
            code, out, err = self.run_cli(args(stream=True))
        self.assertEqual(code, 0)
        self.assertEqual(out.strip(), "ok")
        self.assertNotIn("not running", err)
        body = stream.call_args.kwargs["json"]
        self.assertIsNone(body["sessionId"])
        self.assertIs(body["stream"], True)

    def test_stream_with_session_carries_the_id(self):
        stream = mock.Mock(return_value=FakeStream(['data: {"delta": "ok"}', "data: [DONE]"]))
        with mock.patch.object(httpx, "stream", stream):
            code, _, _ = self.run_cli(args(stream=True, session_id="abc"))
        self.assertEqual(code, 0)
        self.assertEqual(stream.call_args.kwargs["json"]["sessionId"], "abc")

    def test_service_errors_surface_as_duck_errors(self):
        stream = mock.Mock(return_value=FakeStream(['data: {"error": "upstream challenge-gated"}']))
        with mock.patch.object(httpx, "stream", stream):
            code, _, err = self.run_cli(args(stream=True))
        self.assertEqual(code, 1)
        self.assertIn("upstream challenge-gated", err)

    def test_plain_chat_stays_direct(self):
        stream = mock.Mock()
        with mock.patch.object(httpx, "stream", stream):
            code, out, _ = self.run_cli(args())
        self.assertEqual(code, 0)
        self.assertEqual(out.strip(), "ok")
        stream.assert_not_called()


if __name__ == "__main__":
    unittest.main()
