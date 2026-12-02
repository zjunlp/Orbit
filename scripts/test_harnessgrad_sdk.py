"""Explicit CLI/dispatch doubles; real native integration is validated separately."""
import json
from pathlib import Path
import sys
import tempfile
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "packages/orbit/assets/harnessgrad"))
from orbit_harnessgrad import OrbitTaskError, OrbitTrialExecutor
from demo import validate_round
from orbit_harnessgrad_task import prepare


def output(value, code=0):
    return SimpleNamespace(stdout=json.dumps(value), stderr="", returncode=code)


class SDKTests(unittest.TestCase):
    def setUp(self):
        self.executor = OrbitTrialExecutor(project="/platform", experiment="study", round_no=2,
                                           orbit=["node", "/orbit/cli.mjs"], env={"HG_AGENT_BACKEND": "mock"})
        self.run = {"id": "r", "state": "succeeded", "cleanup": "done", "reason": None,
                    "spec": {"tags": {"hg.request_sha256": "digest", "hg.task": "t"}}}
        self.native = {"task_id": "t", "answer": "", "invalid": {"stage": "native admission"},
                       "native_extra": {"unknown_value": None}}
        self.receipt = {"schema": "orbit.harnessgrad-task-result/1", "orbit_run_id": "r",
                        "request_sha256": "digest", "task_id": "t", "exit_code": 0,
                        "dispatch": "not_dispatched", "result": self.native}

    def test_submit_uses_stdin_and_retains_native_paths(self):
        identity = "12345678-1234-4234-8234-123456789012"
        response = {**self.run, "submission": {"requestId": identity}}
        self.executor._call = Mock(return_value=output(response))
        run = self.executor.submit(Path("/candidate"), {"task_id": "t"}, request_id=identity,
                                   _private_paths=(Path("/private"),), recordings_root=Path("/recordings"))
        args, kwargs = self.executor._call.call_args
        self.assertEqual(args[:2], ("harnessgrad-task", "-"))
        self.assertIn(identity, args)
        payload = json.loads(kwargs["payload"])
        self.assertEqual(payload["context"], {"experiment": "study", "round": 2})
        self.assertEqual(payload["options"]["_private_paths"], ["/private"])
        self.assertEqual(payload["options"]["recordings_root"], "/recordings")
        self.assertEqual(run["id"], "r")
        self.executor.submit(Path("/candidate"), {"task_id": "t"}, request_id=identity,
                             _private_paths=(Path("/private"),), recordings_root=Path("/recordings"))
        self.assertEqual(self.executor.runs, ["r"])

    def test_rejects_live_process_objects_before_submission(self):
        self.executor._call = Mock()
        with self.assertRaisesRegex(ValueError, "task_budget_context"):
            self.executor.submit("/candidate", {"task_id": "t"}, task_budget_context=object())
        self.executor._call.assert_not_called()

    def test_credentials_must_use_daemon_environment(self):
        self.executor.env["OPENAI_API_KEY"] = "explicit-test-value"
        self.executor._call = Mock()
        with self.assertRaisesRegex(ValueError, "pass_env"):
            self.executor.submit("/candidate", {"task_id": "t"})
        self.executor._call.assert_not_called()

    def test_submission_failure_retains_recovery_identity(self):
        self.executor._call = Mock(side_effect=OrbitTaskError("connection closed"))
        with self.assertRaises(OrbitTaskError) as raised:
            self.executor.submit("/candidate", {"task_id": "t"})
        self.assertIsNotNone(raised.exception.request_id)
        self.assertIn("orbit submission", str(raised.exception))
        self.executor._call.assert_called_once()

    def test_mismatched_submission_identity_is_not_accepted(self):
        self.executor._call = Mock(return_value=output({**self.run, "submission": {"requestId": "other"}}))
        with self.assertRaises(OrbitTaskError) as raised:
            self.executor.submit("/candidate", {"task_id": "t"})
        self.assertEqual(raised.exception.run_id, "r")

    def test_native_result_is_not_rescored_or_replaced(self):
        self.executor._call = Mock(side_effect=[output([self.run]), output(self.receipt)])
        self.executor._active.add("r")
        self.assertEqual(self.executor.collect("r")["result"], self.native)
        self.assertEqual(self.executor._active, set())

    def test_cleanup_failure_cannot_return_a_native_score(self):
        self.executor._call = Mock(return_value=output([{**self.run, "cleanup": "failed"}], 1))
        with self.assertRaisesRegex(OrbitTaskError, "cleanup=failed"):
            self.executor.collect("r")
        self.executor._call.assert_called_once()

    def test_receipt_must_match_its_task_and_run(self):
        for patch_value in ({"orbit_run_id": "other"}, {"request_sha256": "other"},
                            {"task_id": "other"}, {"exit_code": 2}, {"result": None}):
            self.executor._call = Mock(side_effect=[output([self.run]), output({**self.receipt, **patch_value})])
            with self.assertRaises(OrbitTaskError):
                self.executor.collect("r")

    def test_missing_result_keeps_the_run_id_in_the_error(self):
        self.executor._call = Mock(side_effect=[output([self.run]), OrbitTaskError("404")])
        with self.assertRaises(OrbitTaskError) as raised:
            self.executor.collect("r")
        self.assertEqual(raised.exception.run_id, "r")

    def test_callback_keeps_dispatch_evidence_and_native_invalid(self):
        dispatch = SimpleNamespace(mark=Mock())
        observe = ModuleType("eval.observe")
        observe.trial_dispatch = dispatch
        self.executor.submit = Mock(return_value=self.run)
        self.executor.collect = Mock(return_value=self.receipt)
        with patch.dict(sys.modules, {"eval": ModuleType("eval"), "eval.observe": observe}):
            result = self.executor(Path("/candidate"), {"task_id": "t"})
        self.assertEqual(result, self.native)
        dispatch.mark.assert_called_once_with("not_dispatched")

    def test_infrastructure_failure_is_invalid_with_no_score(self):
        self.executor.submit = Mock(return_value=self.run)
        self.executor.collect = Mock(side_effect=OrbitTaskError("lost", run_id="r"))
        result = self.executor(Path("/candidate"), {"task_id": "t"})
        self.assertIn("invalid", result)
        self.assertNotIn("score", result)
        self.assertNotIn("verdict", result)
        self.assertEqual(result["orbit"]["run_id"], "r")

    def test_context_cancels_pending_submissions_even_after_normal_return(self):
        self.executor._active.update(("a", "b"))
        self.executor.cancel = Mock()
        with self.executor:
            pass
        self.assertEqual({call.args[0] for call in self.executor.cancel.call_args_list}, {"a", "b"})

    def test_recovery_lookup_does_not_submit(self):
        identity = "12345678-1234-4234-8234-123456789012"
        self.executor._call = Mock(return_value=output({"run": self.run}))
        self.assertEqual(self.executor.lookup(identity), self.run)
        self.executor._call.assert_called_once_with("submission", identity, "--json")

    def test_malformed_wait_is_not_a_native_result(self):
        for value in (None, {}, [], [None], [self.run, self.run]):
            self.executor._call = Mock(return_value=output(value))
            with self.assertRaises(OrbitTaskError) as raised:
                self.executor.collect("r")
            self.assertEqual(raised.exception.run_id, "r")

    def test_missing_cli_is_an_infrastructure_error_with_submission_identity(self):
        with patch('orbit_harnessgrad.subprocess.run', side_effect=FileNotFoundError('orbit')):
            with self.assertRaises(OrbitTaskError) as raised:
                self.executor.submit('/candidate', {'task_id': 't'})
        self.assertIsNotNone(raised.exception.request_id)

    def test_wait_transport_failure_keeps_run_active_for_cancellation(self):
        self.executor._active.add('r')
        self.executor._call = Mock(side_effect=OrbitTaskError('connection closed'))
        with self.assertRaises(OrbitTaskError) as raised:
            self.executor.collect('r')
        self.assertEqual(raised.exception.run_id, 'r')
        self.assertEqual(self.executor._active, {'r'})

    def test_blank_native_run_id_uses_the_experiment(self):
        runner = ModuleType('eval.run.runner')
        runner.run_one = lambda repo, task, run_id='', sandbox=True: None
        trusted = ModuleType('harnessgrad.trusted_runner')
        trusted._tree_sha = lambda repo: 'sha256:' + 'a' * 64
        modules = {'eval.run.runner': runner, 'harnessgrad.trusted_runner': trusted}
        with tempfile.TemporaryDirectory() as directory, patch.dict(sys.modules, modules), patch('sys.version_info', (3, 12)):
            (Path(directory) / 'harness.json').write_text('{}')
            request = {'schema': 'orbit.harnessgrad-task/1', 'harness': directory,
                       'task': {'task_id': 't'}, 'context': {'experiment': 'study', 'round': 0},
                       'options': {'run_id': ''}}
            self.assertEqual(prepare(request)['options']['run_id'], 'study')
            request['options']['run_id'] = 'native-study'
            self.assertEqual(prepare(request)['options']['run_id'], 'native-study')

    def test_demo_rejects_actor_failure_even_when_orbit_succeeded_and_score_is_zero(self):
        native = {'per_task': {'t': 0.0}, 'actor_execution': {'tasks': {'dispatched': 1}}}
        run = {'task_id': 't', 'run_id': 'r', 'state': 'succeeded', 'cleanup': 'done',
               'lease': 'released', 'dispatch': 'dispatched', 'native_exit_code': 0}
        validate_round(native, [run], ['t'], 0.0)
        with self.assertRaises(RuntimeError):
            validate_round(native, [{**run, 'native_exit_code': 1}], ['t'], 0.0)
        with self.assertRaises(RuntimeError):
            validate_round({**native, 'harness_failed': {'t': {'reason': 'read-only workdir'}}}, [run], ['t'], 0.0)
        with self.assertRaises(RuntimeError):
            validate_round(native, [run, run], ['t'], 0.0)
        with self.assertRaises(RuntimeError):
            validate_round(native, [run], ['t'], 1.0)


if __name__ == "__main__":
    unittest.main()
