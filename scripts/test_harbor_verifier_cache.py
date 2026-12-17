"""Exercise the verifier bootstrap with a fake Harbor environment and no downloads."""
import hashlib
import importlib.util
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

FILE = Path(__file__).resolve().parents[1] / "packages/orbit/assets/python/orbit_harbor_trial.py"
spec = importlib.util.spec_from_file_location("orbit_harbor", FILE)
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class VerifierCacheTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.archive = Path(folder.name) / "uv.tar.gz"
        self.archive.write_bytes(b"test fixture")
        self.env = SimpleNamespace(
            exec=AsyncMock(return_value=SimpleNamespace(return_code=0, stdout="/bin:/usr/bin")),
            upload_file=AsyncMock(),
        )
        self.hooks = {}
        self.verifier = SimpleNamespace(env={"UV_DEFAULT_INDEX": "http://cache/simple"})
        trial = SimpleNamespace(
            config=SimpleNamespace(verifier=self.verifier),
            agent_environment=self.env,
            add_hook=self.hooks.__setitem__,
        )
        hooks = SimpleNamespace(TrialEvent=SimpleNamespace(VERIFICATION_START="verify"))
        with patch.dict(sys.modules, {"harbor.trial.hooks": hooks}):
            runner._add_verifier_cache(trial, self.archive)

    async def test_verifier_only_and_installed_tools_first(self):
        self.assertEqual(list(self.hooks), ["verify"])
        self.env.upload_file.assert_not_awaited()
        self.env.exec.assert_not_awaited()
        self.assertNotIn("PATH", self.verifier.env)

        async def receive(local, remote):
            self.assertEqual(local.read_bytes(), b"test fixture")
            self.assertTrue(remote.endswith(".tar.gz"))

        self.env.upload_file.side_effect = receive
        with patch.object(runner, "UV_ARCHIVE_SHA256", hashlib.sha256(b"test fixture").hexdigest()):
            await self.hooks["verify"](None)
        self.assertEqual(self.verifier.env["UV_DEFAULT_INDEX"], "http://cache/simple")
        self.assertTrue(self.verifier.env["PATH"].startswith("/bin:/usr/bin:/tmp/.orbit-verifier-"))
        self.assertEqual(self.env.upload_file.await_count, 1)
        self.assertEqual(self.env.exec.await_count, 1)
        self.assertEqual(self.env.exec.await_args.kwargs["timeout_sec"], 300)

    async def test_staging_timeout_cannot_publish_an_incomplete_cache(self):
        self.env.exec.side_effect = RuntimeError("Command timed out")
        with patch.object(runner, "UV_ARCHIVE_SHA256", hashlib.sha256(b"test fixture").hexdigest()):
            with self.assertRaisesRegex(RuntimeError, "timed out"):
                await self.hooks["verify"](None)
        self.assertNotIn("PATH", self.verifier.env)
        self.assertEqual(self.env.upload_file.await_count, 1)

    async def test_wrong_archive_never_leaves_host(self):
        with self.assertRaisesRegex(ValueError, "uv 0.9.5"):
            await self.hooks["verify"](None)
        self.env.upload_file.assert_not_awaited()
        self.env.exec.assert_not_awaited()

    async def test_failed_setup_does_not_change_path(self):
        self.env.exec.return_value.return_code = 1
        with patch.object(runner, "UV_ARCHIVE_SHA256", hashlib.sha256(b"test fixture").hexdigest()):
            with self.assertRaisesRegex(RuntimeError, "stage verifier"):
                await self.hooks["verify"](None)
        self.assertNotIn("PATH", self.verifier.env)


if __name__ == "__main__":
    unittest.main()
