"""Explicit in-process benchmark/client doubles; no Docker or model calls."""

import asyncio
import copy
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "packages/orbit/assets/python"), str(ROOT / "examples/rsi")]

AVAILABLE = importlib.util.find_spec("flashrsi") is not None
if AVAILABLE:
    from flashrsi_control.control import Target
    from orbit_evals import EvaluationError
    from orbit_evals.adapters._flashrsi import FlashRSIBenchmark
    from orbit_evals.adapters.flashrsi import create_evaluator
    from orbit_evals.candidate_flashrsi import credentials, solve


class FakeClient:
    def __init__(self, directory):
        self.work_root = directory
        self.calls = []
        self.artifacts = {}
        self.closed = False

    async def evaluate_async(self, body, *, context=None):
        self.calls.append((body, context))
        candidate = Path(body["methods"][0]["candidate"]["source"])
        entries, trials = [], []
        for identity in body["tasks"]:
            output = self.work_root / ("solve-" + identity)
            await solve(
                candidate,
                {
                    "schema": "orbit.candidate/1",
                    "task_id": identity,
                    "input": {
                        "kind": "text",
                        "questions": [
                            {
                                "id": "0",
                                "prompt": body["taskPrompts"][identity].get("selected", f"Answer with the word {identity}."),
                            }
                        ],
                    },
                    "workdir": str(self.work_root),
                },
                output,
            )
            self.artifacts[identity] = (
                output / "flashrsi-trajectories.json"
            ).read_text()
            answer = json.loads((output / "answers.json").read_text())["0"]
            value = 100 if answer == identity else 0
            entries.append(
                {
                    "task": identity,
                    "trial": "trial-" + identity,
                    "evaluation": "valid",
                    "value": value,
                    "solveRunId": identity,
                    "verifyRunId": "verify-" + identity,
                }
            )
            trials.append(
                {"id": "trial-" + identity, "method": "candidate", "task": identity,
                 "solveRunId": identity, "verifyRunId": "verify-" + identity, "outcome": {"metrics": {"nativeExtra": 7}}}
            )
        self.result = {
            "cleanup": {"complete": True},
            "job": {"id": "explicit-fake"},
            "trials": trials,
            "report": {
                "metric": "score",
                "revision": 1,
                "methods": [
                    {
                        "entries": entries,
                        "method": "candidate",
                        "official": {
                            "value": sum(e["value"] for e in entries) / len(entries),
                            "partial": False,
                        },
                    }
                ],
            },
        }
        return copy.deepcopy(self.result)

    def read_artifact(self, run_id, path):
        assert path == "flashrsi-trajectories.json"
        return self.artifacts[run_id]

    def close(self):
        self.closed = True


@unittest.skipUnless(AVAILABLE, "requires the patched FlashRSI checkout on PYTHONPATH")
class FlashRSIEvaluationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        source = self.root / "agent"
        source.mkdir()
        (source / "components.yaml").write_text("prompt: [instructions.md]\n")
        (source / "instructions.md").write_text("Return the requested word.")
        self.target = Target(
            {"source_dir": str(source), "llm": {"model_name": "effective-model"}}
        )
        self.client = FakeClient(self.root)
        self.catalog = {
            "benchmarkDigest": "sha256:" + "a" * 64,
            "benchmarkContentDigest": "sha256:" + "b" * 64,
            "capabilities": {"candidateProtocol": "orbit.candidate/1", "candidateInputKind": "text"},
            "metrics": [],
            "official": {
                "name": "official",
                "metric": "score",
                "unit": "task",
                "errors": "exclude",
            },
            "tasks": [
                {
                    "id": name,
                    "title": "not the question",
                    "public": {
                        "prompt": f"Answer with the word {name}.",
                        "metadata": {"public": True},
                    },
                }
                for name in ("alpha", "beta", "gamma")
            ],
        }
        self.config = {
            "name": "control",
            "split_counts": {"train": 1, "dev": 1, "test": 1},
        }
        self.provider = FlashRSIBenchmark({}, self.config, self.client, self.catalog)

    def test_framework_splits_native_candidate_and_official_scores(self):
        splits = self.provider.load()
        self.assertEqual([len(splits[k]) for k in ("train", "dev", "test")], [1, 1, 1])
        tasks = tuple(self.provider._tasks.values())
        result = asyncio.run(
            self.provider.evaluate(self.target, tasks, snapshot=self.target.snapshot)
        )
        self.assertEqual([t.task for t in result], list(tasks))
        self.assertEqual([t.metrics["score"] for t in result], [100, 100, 100])
        self.assertEqual(result[0].metrics["nativeExtra"], 7)
        self.assertEqual(result[0].usage["calls"], 0)
        body, context = self.client.calls[0]
        self.assertEqual(
            body["expectedBenchmarkDigest"], self.catalog["benchmarkDigest"]
        )
        digest = self.catalog["benchmarkContentDigest"]
        self.assertEqual(body["expectedBenchmarkContentDigest"], digest)
        self.assertEqual(self.provider.metadata["benchmark_content_digest"], digest)
        self.assertEqual(tasks[0].metadata["orbit_benchmark_content_digest"], digest)
        candidate = body["methods"][0]["candidate"]
        saved = json.loads((Path(candidate["source"]) / "config.json").read_text())
        self.assertEqual(saved["config"]["llm"]["model_name"], "effective-model")
        self.assertEqual(context["candidate_id"], self.target.snapshot.id)
        with self.assertRaisesRegex(RuntimeError, "already scored"):
            self.provider.grade(result)

    def test_splits_and_per_question_edits_keep_the_same_candidate(self):
        alpha, beta = [self.provider._tasks[name] for name in ("alpha", "beta")]
        changed = replace(alpha, question="Answer with the word beta.")
        for tasks in ([alpha], [beta], [changed, beta]):
            asyncio.run(self.provider.evaluate(self.target, tasks))
        bodies = [body for body, _ in self.client.calls]
        candidates = [body["methods"][0]["candidate"] for body in bodies]
        self.assertEqual(len({item["digest"] for item in candidates}), 1)
        self.assertTrue(all(item["inputKind"] == "text" for item in candidates))
        self.assertNotIn("prompts", json.loads((Path(candidates[0]["source"]) / "config.json").read_text()))
        self.assertEqual(bodies[-1]["taskPrompts"]["alpha"]["selected"], changed.question)
        self.assertEqual(set(bodies[0]["taskPrompts"]), {"alpha"})

    def test_reused_source_keeps_the_native_answer_and_trajectory(self):
        task = self.provider._tasks["alpha"]
        asyncio.run(self.provider.evaluate(self.target, [task]))
        body = self.client.calls[0][0]
        harness = {"methods": body["methods"], "expectedIdentities": {"candidate": "sha256:" + "c"*64}}
        frozen = FlashRSIBenchmark({"harness": harness}, self.config, self.client, self.catalog)
        row, = frozen._trajectories([task], "other-target", self.client.result, body["methods"][0])
        self.assertEqual(row.output, "alpha")
        self.assertEqual(row.usage["calls"], 0)

    def test_workspace_catalog_rejected_before_starting_a_trial(self):
        self.catalog["capabilities"]["candidateInputKind"] = "workspace"
        with self.assertRaisesRegex(ValueError, "text benchmark"):
            FlashRSIBenchmark({}, self.config, self.client, self.catalog)
        self.assertEqual(self.client.calls, [])

    def test_registered_harness_keeps_requested_order_and_marks_missing_trajectory(self):
        options = {"harness": {"name": "h0", "agent": "custom", "auth": "example"}}
        provider = FlashRSIBenchmark(options, self.config, self.client, self.catalog)
        digest = "sha256:" + "e"*64
        self.client.check = lambda body: {"revisions": {"h0": {"identity": {"exact": True, "digest": digest}}}}
        self.client.read_trajectory = lambda run: None
        tasks = [provider._tasks[key] for key in ("beta", "alpha")]
        async def evaluate(body, *, context):
            self.assertEqual(body["expectedIdentities"], {"h0": digest})
            rows = [{"method":"h0", "trial": task, "task": task, "evaluation":"valid",
                     "value": 1, "solveRunId": task, "verifyRunId": None} for task in reversed(body["tasks"])]
            return {"cleanup":{"complete":True}, "job":{"id":"job"},
                    "trials":[{**e, "id":e["trial"], "outcome":{}} for e in rows],
                    "report":{"metric":"score","revision":1,"methods":[
                        {"method":"h0", "entries":rows,"official":{"value":1}}]}}
        self.client.evaluate_async = evaluate
        calls = []
        result = asyncio.run(provider.evaluate(self.target, tasks, on_rollout=calls.append))
        self.assertEqual([r.task for r in result], tasks)
        self.assertEqual(len(calls), 1)
        self.assertFalse(result[0].messages[0]["available"])
        with self.assertRaisesRegex(ValueError, "prompt edits"):
            asyncio.run(provider.evaluate(self.target, [replace(tasks[0], question="other")]))

    def test_single_question_id_is_independent_of_benchmark_task_id(self):
        task = self.provider._tasks["alpha"]
        (result,) = asyncio.run(self.provider.evaluate(self.target, [task]))
        output = self.root / "solve-alpha"
        self.assertEqual(
            json.loads((output / "answers.json").read_text()), {"0": "alpha"}
        )
        records = json.loads((output / "flashrsi-trajectories.json").read_text())
        self.assertEqual(set(records["trajectories"]), {"alpha"})
        self.assertEqual(result.task.task_id, "alpha")
        self.assertEqual(result.metrics["score"], 100)

    def test_multiple_questions_are_rejected_before_agent_execution(self):
        with self.assertRaisesRegex(ValueError, "exactly one text question"):
            asyncio.run(
                solve(
                    self.root,
                    {
                        "schema": "orbit.candidate/1",
                        "task_id": "alpha",
                        "input": {
                            "kind": "text",
                            "questions": [
                                {"id": "0", "prompt": "first"},
                                {"id": "1", "prompt": "second"},
                            ],
                        },
                    },
                    self.root,
                )
            )

    def test_prompt_override_changes_solver_but_not_benchmark_scoring(self):
        original = self.provider._tasks["alpha"]
        task = replace(original, question="Answer with the word beta.")
        (result,) = asyncio.run(self.provider.evaluate(self.target, [task]))
        self.assertEqual(result.task, task)
        self.assertEqual(result.output, "beta")
        self.assertEqual(result.metrics["score"], 0)

    def test_reject_non_public_question_and_incompatible_official_metric(self):
        for edit in (
            lambda c: c["tasks"][0].pop("public"),
            lambda c: c["official"].update(metric="other"),
            lambda c: c.update(
                metrics=[{"name": "score", "primary": True, "higherIsBetter": False}]
            ),
        ):
            catalog = copy.deepcopy(self.catalog)
            edit(catalog)
            with self.assertRaises(ValueError):
                FlashRSIBenchmark({}, self.config, self.client, catalog)

    def test_reject_duplicate_task_or_scoring_data_override_before_submit(self):
        task = self.provider._tasks["alpha"]
        for tasks in ([task, task], [replace(task, ground_truth="private answer")]):
            with self.assertRaises(ValueError):
                asyncio.run(self.provider.evaluate(self.target, tasks))
        self.assertEqual(self.client.calls, [])

    def test_official_mean_cleanup_and_candidate_identity_are_enforced(self):
        tasks = (self.provider._tasks["alpha"],)
        asyncio.run(self.provider.evaluate(self.target, tasks))
        original = copy.deepcopy(self.client.result)
        for edit in (
            lambda r: r["cleanup"].update(complete=False),
            lambda r: r["report"]["methods"][0]["official"].update(value=0),
            lambda r: r["report"]["methods"][0]["entries"].append(
                r["report"]["methods"][0]["entries"][0]
            ),
        ):
            result = copy.deepcopy(original)
            edit(result)
            with self.assertRaises(EvaluationError):
                self.provider._trajectories(tasks, self.target.snapshot.id, result)
        with self.assertRaises(EvaluationError):
            self.provider._trajectories(tasks, "wrong-snapshot", original)

    def test_credentials_are_references_and_must_match_effective_config(self):
        with patch.dict(os.environ, {"TEST_MODEL_KEY": "private-value"}):
            value = {"llm": {"api_key": "private-value", "model_name": "visible"}}
            self.assertEqual(
                credentials(value, {"llm.api_key": "TEST_MODEL_KEY"}),
                {"llm": {"api_key": None, "model_name": "visible"}},
            )
            with self.assertRaisesRegex(ValueError, "differs"):
                credentials(
                    {"llm": {"api_key": "different"}}, {"llm.api_key": "TEST_MODEL_KEY"}
                )
            with self.assertRaisesRegex(ValueError, "map credential"):
                credentials(value, {})

    def test_text_protocol_rejects_workspace_instead_of_native_environment(self):
        with self.assertRaisesRegex(ValueError, "text benchmark input only"):
            asyncio.run(
                solve(
                    self.root,
                    {"schema": "orbit.candidate/1", "input": {"kind": "workspace"}},
                    self.root,
                )
            )

    def test_provider_close_and_factory_failure_close_client(self):
        asyncio.run(self.provider.aclose())
        self.assertTrue(self.client.closed)
        client = FakeClient(self.root)
        client.catalog = lambda name, agent=None: {"tasks": [], "official": None}
        with (
            patch(
                "orbit_evals.adapters.flashrsi.EvaluationClient", return_value=client
            ),
            self.assertRaises(ValueError),
        ):
            asyncio.run(
                create_evaluator(
                    {"work_root": str(self.root)}, benchmark_config=self.config
                )
            )
        self.assertTrue(client.closed)


if __name__ == "__main__":
    unittest.main()
