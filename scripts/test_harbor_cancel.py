"""Exercise the Harbor connector's process-group commands with disposable local children."""
import asyncio
import importlib.util
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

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

    def test_exited_launcher_cannot_confirm_cancellation(self):
        with tempfile.TemporaryDirectory() as root:
            launch, stop = runner._agent_commands("true", root + "/tag")
            subprocess.run(["bash", "-c", launch], check=True, timeout=5)
            self.assertNotEqual(subprocess.run(["bash", "-c", stop], timeout=5).returncode, 0)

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


class ConnectorTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        modules = {
            "harbor.agents.base": SimpleNamespace(BaseAgent=object),
            "harbor.agents.installed.base": SimpleNamespace(NonZeroAgentExitCodeError=RuntimeError),
        }
        with patch.dict(sys.modules, modules):
            self.collections = []
            cls = runner._connector_class(self.collections)
        self.agent = object.__new__(cls)
        self.agent._argv = ["true"]
        self.agent._sentinel = None
        self.agent._handoff = {"env": {}, "pathDirs": [], "home": "/home/test", "agentDir": "logs"}

    async def cancelled(self, outcome, expected):
        env = SimpleNamespace(
            exec=AsyncMock(side_effect=[asyncio.CancelledError(), outcome]),
            upload_file=AsyncMock(), download_dir=AsyncMock(),
        )
        with self.assertRaises(expected) as raised:
            await self.agent.run("fixture", env, None)
        launch, stop = env.exec.await_args_list
        self.assertEqual(launch.kwargs, {})
        self.assertIn("kill -STOP", stop.args[0])
        self.assertEqual(stop.kwargs, {"timeout_sec": 120, "user": "root"})
        env.download_dir.assert_awaited_once_with("/home/test", "logs")
        self.assertTrue(self.collections[-1]["copied"])
        self.assertLessEqual(self.collections[-1]["startMs"], self.collections[-1]["endMs"])
        return raised.exception

    async def test_collection_duration_on_success_and_failure(self):
        for copied in (False, True):
            env = SimpleNamespace(
                exec=AsyncMock(return_value=SimpleNamespace(return_code=0, stdout="", stderr="")),
                upload_file=AsyncMock(),
                download_dir=AsyncMock(side_effect=None if copied else OSError("copy failed")),
            )
            self.agent.logger = SimpleNamespace(warning=lambda _: None)
            with tempfile.TemporaryDirectory() as logs, patch.object(
                runner.time, "time_ns", side_effect=[17_000_000, 31_100_000]
            ):
                self.agent.logs_dir = logs
                await self.agent.run("fixture", env, None)
            self.assertEqual(self.collections[-1], {"startMs": 17, "endMs": 31, "copied": copied})

    async def test_confirmed_stop_preserves_harbor_cancellation(self):
        await self.cancelled(SimpleNamespace(return_code=0), asyncio.CancelledError)

    async def test_unconfirmed_stop_is_infrastructure_failure(self):
        await self.cancelled(SimpleNamespace(return_code=1), runner.OrbitCancellationError)
        for failure in (TimeoutError(), RuntimeError("Docker failed")):
            error = await self.cancelled(failure, runner.OrbitCancellationError)
            self.assertIs(error.__cause__, failure)


@unittest.skipUnless(importlib.util.find_spec("harbor"), "requires the official Harbor runtime")
class CancellationPolicyTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_unconfirmed_stop_disables_grading(self):
        from harbor.models.trial.result import ExceptionInfo, StepResult, TrialResult
        from harbor.trial.single_step import SingleStepTrial
        from harbor.trial.trial import Trial

        class ConfigCaptured(Exception):
            pass

        with tempfile.TemporaryDirectory() as root, patch.object(
            Trial, "create", new=AsyncMock(side_effect=ConfigCaptured())
        ) as create:
            request = {
                "taskPath": root, "trialsDir": root, "trialName": "fixture",
                "agent": {"name": "orbit", "instructionSentinel": "{}", "overrideTimeoutSec": 3},
            }
            with self.assertRaises(ConfigCaptured):
                await runner._run(request, ["true"])
            config = create.await_args.args[0]
        self.assertEqual(config.agent.override_timeout_sec, 3)
        self.assertEqual(list(config.override_error_policy), ["OrbitCancellationError"])
        error = ExceptionInfo.from_exception(
            runner.OrbitCancellationError("fixture"), override_error_policy=config.override_error_policy
        )
        self.assertFalse(error.policy.should_grade)
        self.assertFalse(error.policy.has_valid_reward)

        result = TrialResult.model_construct(exception_info=error)
        step = StepResult(step_name="fixture", exception_info=error)
        trial = SimpleNamespace(config=config, result=result, _emit=AsyncMock())
        await SingleStepTrial._run_verifier(trial)
        await Trial._run_step_verifier(trial, None, step, artifacts_dir=Path(root), mode=None)
        trial._emit.assert_not_awaited()
        self.assertIsNone(result.verifier)
        self.assertIsNone(step.verifier)


if __name__ == "__main__":
    unittest.main()
