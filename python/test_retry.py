"""Regression tests for the upstream gate handling in DuckClient.stream.

The bug these lock down: a 418 ERR_CHALLENGE was treated as "the proof expired",
so the client solved the challenge again immediately, down the same socket, and
burned every attempt inside the penalty window. A gated request has to *wait*
before it re-handshakes, and it has to drop the socket pool first.

Run: python3 -m unittest test_retry -v
"""

import json
import unittest
from unittest import mock

import duck_client as dc


class FakeResponse:
    def __init__(self, status_code, body=b"", lines=None):
        self.status_code = status_code
        self._body = body
        self._lines = lines or []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self):
        return self._body

    def iter_lines(self):
        yield from self._lines


class FakeHTTP:
    """Hands out scripted responses, and records the order of events."""

    def __init__(self, script, events):
        # Keep the reference: a reset hands out a new pool over the same script.
        self.script = script
        self.events = events

    def stream(self, method, url, headers=None, content=None):
        self.events.append("post")
        return self.script.pop(0)

    def close(self):
        pass


def gate_body(status=418, etype="ERR_CHALLENGE", override="d78d"):
    return json.dumps(
        {"action": "error", "status": status, "type": etype, "overrideCode": override, "cd": {}}
    ).encode()


SSE_OK = [
    'data: {"action":"success","message":"hel"}',
    'data: {"action":"success","message":"lo"}',
    "data: [DONE]",
]


class GateTest(unittest.TestCase):
    def setUp(self):
        # The on-disk proof cache would let a previous run's proof satisfy the
        # first mint and shift the event order this suite asserts.
        self._cache = mock.patch.object(dc, "PROOF_CACHE", "/nonexistent/duck/proof.json")
        self._cache.start()

    def tearDown(self):
        self._cache.stop()

    def make(self, script):
        events = []
        client = dc.DuckClient()
        client.events = events
        client.http = FakeHTTP(script, events)

        def new_http():
            return FakeHTTP(script, events)

        # Drive the real _get_proof cache/floor logic; only the network is faked.
        client.bootstrap = lambda: client
        client.fetch_challenge = lambda: "challenge-src"

        def solve(src):
            events.append("mint")
            return {"server_hashes": [src], "client_hashes": ["c"], "meta": {}}

        client.solve = solve
        client.build_proof = lambda solved: "proof"
        client._new_http = new_http

        def reset(keep_proof=False):
            events.append("reset-keep" if keep_proof else "reset")
            client.http = new_http()
            if not keep_proof:
                client._proof = None
                client._proof_ts = 0.0

        client._reset = reset
        return client

    def run_stream(self, client, retries=3):
        return "".join(
            client.stream("m", [{"role": "user", "content": "hi"}], {}, retries=retries)
        )

    def test_recovers_after_two_gates(self):
        client = self.make([FakeResponse(418, gate_body()), FakeResponse(429, gate_body(429, "ERR_RATE_LIMIT")), FakeResponse(200, lines=SSE_OK)])
        sleeps = []
        with mock.patch.object(dc.time, "sleep", side_effect=sleeps.append), \
             mock.patch.object(dc.random, "uniform", return_value=0.0):
            self.assertEqual(self.run_stream(client), "hello")
            self.assertEqual(len(sleeps), 2)

    def test_mints_after_a_rejected_challenge(self):
        """A 418 is a rejected proof: replaying it never works, so mint again."""
        client = self.make([FakeResponse(418, gate_body()), FakeResponse(200, lines=SSE_OK)])
        with mock.patch.object(dc.time, "sleep", side_effect=lambda _s: client.events.append("sleep")), \
             mock.patch.object(dc.random, "uniform", return_value=0.0):
            self.run_stream(client)
        self.assertEqual(client.events, ["mint", "post", "sleep", "reset", "mint", "post"])

    def test_throttle_keeps_the_proof(self):
        """A 429 is a rate limit, not a bad proof: wait, don't spend a handshake."""
        client = self.make(
            [
                FakeResponse(418, gate_body()),
                FakeResponse(429, gate_body(429, "ERR_RATE_LIMIT")),
                FakeResponse(200, lines=SSE_OK),
            ]
        )
        with mock.patch.object(dc.time, "sleep"), mock.patch.object(dc.random, "uniform", return_value=0.0):
            self.run_stream(client)
        self.assertEqual(client.events.count("mint"), 2)
        self.assertIn("reset-keep", client.events)

    def test_fails_over_to_the_other_origin(self):
        client = self.make([FakeResponse(418, gate_body()), FakeResponse(200, lines=SSE_OK)])
        client.alt_base = "https://duckduckgo.com"
        with mock.patch.object(dc.time, "sleep"), mock.patch.object(dc.random, "uniform", return_value=0.0):
            self.run_stream(client)
        self.assertEqual(client.base, "https://duckduckgo.com")

    def test_resets_sockets_on_gate(self):
        client = self.make([FakeResponse(418, gate_body()), FakeResponse(200, lines=SSE_OK)])
        with mock.patch.object(dc.time, "sleep"), mock.patch.object(dc.random, "uniform", return_value=0.0):
            self.run_stream(client)
        self.assertEqual(client.events.count("reset") + client.events.count("reset-keep"), 1)

    def test_input_errors_are_permanent(self):
        client = self.make([FakeResponse(400, gate_body(400, "ERR_BAD_REQUEST", None))])
        with mock.patch.object(dc.time, "sleep") as sleep:
            with self.assertRaises(dc.DuckError) as ctx:
                self.run_stream(client)
        self.assertTrue(ctx.exception.permanent)
        self.assertEqual(client.events, ["mint", "post"])
        sleep.assert_not_called()

    def test_gives_up_with_actionable_message(self):
        client = self.make([FakeResponse(418, gate_body()) for _ in range(2)])
        with mock.patch.object(dc.time, "sleep"), mock.patch.object(dc.random, "uniform", return_value=0.0):
            with self.assertRaises(dc.DuckError) as ctx:
                self.run_stream(client, retries=2)
        self.assertIn("gating this IP", str(ctx.exception))

    def test_budget_stops_long_stalls(self):
        client = self.make([FakeResponse(418, gate_body()) for _ in range(6)])
        with mock.patch.dict("os.environ", {"DUCK_RETRY_BUDGET_S": "10"}), \
             mock.patch.object(dc.time, "sleep", side_effect=lambda _s: client.events.append("sleep")), \
             mock.patch.object(dc.random, "uniform", return_value=0.0):
            with self.assertRaises(dc.DuckError):
                self.run_stream(client, retries=6)
        # 418 base 4 s: a 4 s wait fits the 10 s budget, the following 8 s does not.
        self.assertEqual(client.events.count("sleep"), 1)


class ErrorInfoTest(unittest.TestCase):
    def test_parses_type_and_override(self):
        self.assertEqual(dc.error_info(gate_body().decode()), ("ERR_CHALLENGE", "d78d"))

    def test_non_json_is_safe(self):
        self.assertEqual(dc.error_info("<html>nope</html>"), (None, None))


if __name__ == "__main__":
    unittest.main()
