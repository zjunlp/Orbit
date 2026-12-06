"""Offline protocol tests with explicit CLI doubles; real checks live in rsi_e2e.py."""
import json
from pathlib import Path
from subprocess import CompletedProcess
import sys
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "packages/orbit/assets/python"))
from orbit_tasks import TaskClient, TaskError, Ticket
from orbit_tasks.protocol import RESULT_SCHEMA, digest, encode, validate_request
from orbit_tasks.adapters.flashrsi import _credentials, FlashRSIExecutor


class SDKTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.client = TaskClient(project="/tmp/source", work_root=self.tmp.name)
        self.ticket = self.client.prepare(adapter="fixture", worker="fixture:run", payload={"text": "中文"},
            context={"experiment_id": "experiment", "evaluation_id": "evaluation", "task_id": "task", "attempt": "1"})
        self.data = self.ticket.read()
        self.run = {"id": "run", "submission": {"requestId": self.data["request_id"]},
                    "spec": self.data["spec"], "state": "succeeded", "cleanup": "done"}
        self.receipt = {"schema": RESULT_SCHEMA, "run_id": "run", "request_id": self.data["request_id"],
            "input_sha256": digest(encode(self.data["request"])), "adapter": "fixture",
            "context": self.data["request"]["context"], "status": "completed", "result": {"native": 4}, "error": None}

    def call(self, *args, **kwargs):
        value = {"submit": self.run, "submission": {"run": self.run},
                 "wait": [self.run], "artifact": self.receipt, "cancel": None}[args[0]]
        return CompletedProcess(args, 0, json.dumps(value), "")

    def test_recoverable_submission_and_native_receipt(self):
        with patch.object(self.client, "_call", side_effect=self.call) as call:
            self.assertEqual(self.client.execute(Ticket(str(self.ticket.path)))["result"], {"native": 4})
            self.client.close()
            self.assertEqual(call.call_args_list[0].args[:4],
                             ("submit", "-", "--request-id", self.data["request_id"]))
            self.assertFalse(self.client._pending)

    def test_lost_ack_looks_up_without_resubmitting(self):
        def lost(*args, **kw):
            if args[0] == "submit":
                raise TaskError("connection lost")
            return self.call(*args, **kw)
        with patch.object(self.client, "_call", side_effect=lost) as call:
            self.assertEqual(self.client.execute(self.ticket)["run_id"], "run")
            self.assertEqual([c.args[0] for c in call.call_args_list].count("submit"), 1)

    def test_uncertain_submission_keeps_ticket_and_identity(self):
        with patch.object(self.client, "_call", side_effect=TaskError("offline")):
            with self.assertRaises(TaskError) as error:
                self.client.submit(self.ticket)
            self.assertEqual(error.exception.request_id, self.data["request_id"])
            self.assertTrue(self.ticket.path.exists())

    def test_conflicting_request_does_not_cancel_original_run(self):
        self.run["spec"] = {"tags": {"task.input_sha256": "different"}}
        with patch.object(self.client, "_call", side_effect=self.call) as call:
            with self.assertRaisesRegex(TaskError, "different inputs"):
                self.client.submit(self.ticket)
            self.client.close()
            self.assertNotIn("cancel", [c.args[0] for c in call.call_args_list])

    def test_incomplete_cleanup_is_never_a_result(self):
        self.run["cleanup"] = "failed"
        with patch.object(self.client, "_call", side_effect=self.call) as call:
            with self.assertRaisesRegex(TaskError, "cleanup"):
                self.client.collect("run", self.ticket)
            self.assertNotIn("artifact", [c.args[0] for c in call.call_args_list])

    def test_failed_execution_is_not_zero(self):
        self.run["state"] = "failed"
        with patch.object(self.client, "_call", side_effect=self.call):
            with self.assertRaisesRegex(TaskError, "failed"):
                self.client.collect("run", self.ticket)

    def test_receipt_identity_must_match(self):
        for field in ("schema", "run_id", "request_id", "input_sha256", "adapter", "context", "status"):
            with self.subTest(field=field):
                old = self.receipt[field]
                self.receipt[field] = "wrong"
                with patch.object(self.client, "_call", side_effect=self.call):
                    with self.assertRaises(TaskError):
                        self.client.collect("run", self.ticket)
                self.receipt[field] = old

    def test_repeated_measurements_get_new_identity(self):
        other = self.client.prepare(adapter="fixture", worker="fixture:run", payload={},
                                    context=self.data["request"]["context"])
        self.assertNotEqual(self.data["request_id"], other.read()["request_id"])

    def test_cancellation_waits_for_cleanup(self):
        with patch.object(self.client, "_call", side_effect=self.call) as call:
            self.client.submit(self.ticket)
            self.client.close()
            self.assertEqual([c.args[0] for c in call.call_args_list], ["submit", "cancel", "wait"])
            with self.assertRaisesRegex(TaskError, "closing"):
                self.client.submit(self.ticket)

    def test_private_inputs_not_in_runspec(self):
        self.assertNotIn("中文", encode(self.data["spec"]).decode())
        self.assertEqual(self.ticket.path.stat().st_mode & 0o777, 0o600)

    def test_rejects_missing_correlation_and_non_json(self):
        request = self.data["request"]
        for key in ("experiment_id", "evaluation_id", "task_id", "attempt"):
            context = dict(request["context"])
            context.pop(key)
            with self.assertRaises(ValueError):
                validate_request({**request, "context": context})
        with self.assertRaises(ValueError):
            encode({"unknown": float("nan")})

    def test_docker_plan_uses_only_readonly_input_mount(self):
        client = TaskClient(project="/tmp/source", work_root=self.tmp.name, backend="docker", image="prepared")
        ticket = client.prepare(adapter="fixture", worker="fixture:run", payload={}, context=self.data["request"]["context"])
        spec = ticket.read()["spec"]
        self.assertEqual(spec["command"][0], "python3")
        self.assertEqual(spec["mounts"][0]["target"], "/orbit-task")
        self.assertEqual(spec["mounts"][0]["mode"], "ro")

    def test_credentials_are_names_not_values(self):
        value = {"llm": {"api_key": "private", "max_tokens": 100}}
        clean = _credentials(value, {"llm.api_key": "MODEL_API_KEY"})
        self.assertEqual(clean, {"llm": {"api_key": None, "max_tokens": 100}})
        with self.assertRaises(ValueError):
            _credentials(value, {})
        executor = FlashRSIExecutor({"project": "/tmp/source", "work_root": self.tmp.name,
            "image": "prepared", "credential_env": [{"path": "llm.api_key", "variable": "MODEL_API_KEY"}]})
        self.assertEqual(executor.credential_env, {"llm.api_key": "MODEL_API_KEY"})
        self.assertEqual(executor.client.pass_env, ["MODEL_API_KEY"])

    def test_environment_capability_is_checked_before_submission(self):
        docker = FlashRSIExecutor({"project": "/tmp/source", "work_root": self.tmp.name,
                                   "image": "prepared"})
        process = FlashRSIExecutor({"project": "/tmp/source", "work_root": self.tmp.name,
                                    "backend": "process", "mem": 3})
        docker.validate(None, [SimpleNamespace(env=None)])
        for executor, environments in [(docker, [None, "supplied_context"]),
                                        (process, [None]), (process, ["harbor"])]:
            with self.subTest(environments=environments):
                with self.assertRaisesRegex(ValueError, "unsupported FlashRSI environments"):
                    executor.validate(None, [SimpleNamespace(env=env) for env in environments])
                self.assertFalse(executor.client.runs)


if __name__ == "__main__":
    unittest.main()
