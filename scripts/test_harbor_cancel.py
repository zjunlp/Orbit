"""Exercise the Harbor connector's process-group commands with disposable local children."""
import importlib.util
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

FILE = Path(__file__).resolve().parents[1] / "packages/orbit/assets/python/orbit_harbor_trial.py"
spec = importlib.util.spec_from_file_location("orbit_harbor", FILE)
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


@unittest.skipUnless(sys.platform == "linux" and shutil.which("setsid"), "Linux process groups")
class CancellationTests(unittest.TestCase):
    def test_exit_and_quoting(self):
        with tempfile.TemporaryDirectory() as root:
            command = "printf '%s' 'a $ b'; exit 17"
            launch, _ = runner._agent_commands(command, root + "/tag")
            r = subprocess.run(["bash", "-c", launch], capture_output=True, text=True, timeout=10)
            self.assertEqual((r.returncode, r.stdout), (17, "a $ b"))

    def test_cancel_only_the_matching_group(self):
        with tempfile.TemporaryDirectory() as root:
            marker = root + "/entry"
            launch, stop = runner._agent_commands("setsid bash -c 'touch active; sleep 6; touch late'", marker)
            _, wrong = runner._agent_commands("true", marker)
            with subprocess.Popen(["bash", "-c", launch], cwd=root, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE) as p:
                for _ in range(100):
                    if Path(root, "active").is_file():
                        break
                    time.sleep(0.02)
                self.assertTrue(Path(root, "active").is_file())
                self.assertNotEqual(subprocess.run(["bash", "-c", wrong], timeout=5).returncode, 0)
                self.assertIsNone(p.poll())
                subprocess.run(["bash", "-c", stop], check=True, timeout=5)
                # A surviving child would still hold the stdout and stderr pipes.
                p.communicate(timeout=3)
                self.assertNotEqual(p.returncode, 0)
                self.assertFalse(Path(root, "late").exists())


if __name__ == "__main__":
    unittest.main()
