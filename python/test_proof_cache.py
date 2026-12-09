"""Proof cache: a proof outlives the process that minted it.

A challenge proof is time-bound, not connection-bound or process-bound, and
minting is the call that attracts the per-IP gate. The CLI therefore reuses a
recent proof from disk instead of paying a handshake on every invocation.

Offline only: DuckClient.bootstrap is patched to fail, so a test that mints is
a test that reaches the network.
"""

import json
import os
import tempfile
import time
import unittest
from unittest import mock

import duck_client as dc


class ProofCacheTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.path = os.path.join(self.dir, "proof.json")
        self.patch = mock.patch.object(dc, "PROOF_CACHE", self.path)
        self.patch.start()
        self.bootstrap = mock.patch.object(dc.DuckClient, "bootstrap", side_effect=AssertionError("minted"))
        self.bootstrap.start()

    def tearDown(self):
        self.bootstrap.stop()
        self.patch.stop()
        for name in os.listdir(self.dir):
            os.unlink(os.path.join(self.dir, name))
        os.rmdir(self.dir)

    def write(self, proof, age):
        with open(self.path, "w", encoding="utf-8") as f:
            json.dump({"proof": proof, "ts": time.time() - age}, f)

    def test_reuses_a_recent_proof(self):
        self.write("cached-proof", age=30)
        client = dc.DuckClient()
        self.assertEqual(client._get_proof(), "cached-proof")
        self.assertEqual(client.jsa, "cached-proof")

    def test_expired_proof_is_minted(self):
        self.write("stale-proof", age=300)
        client = dc.DuckClient()
        with self.assertRaises(AssertionError):
            client._get_proof()

    def test_missing_file_is_not_an_error(self):
        client = dc.DuckClient()
        with self.assertRaises(AssertionError):
            client._get_proof()

    def test_opt_out_ignores_the_cache(self):
        self.write("cached-proof", age=30)
        with mock.patch.dict("os.environ", {"DUCK_NO_PROOF_CACHE": "1"}):
            client = dc.DuckClient()
        with self.assertRaises(AssertionError):
            client._get_proof()

    def test_written_proof_is_private(self):
        client = dc.DuckClient()
        client._proof, client._proof_ts = "fresh", time.time()
        client._save_cached_proof()
        mode = os.stat(self.path).st_mode & 0o777
        self.assertEqual(mode, 0o600)


if __name__ == "__main__":
    unittest.main()
