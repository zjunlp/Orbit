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
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [
    str(ROOT / "packages/orbit/assets/python"),
    str(ROOT / "examples/rsi"),
    str(ROOT / "integrations/rsi"),
]

from orbit_evals import EvaluationError, EvaluationResult, predict_workload, scheduling_progress
from orbit_rsi._scheduling import StructurePlan
from orbit_rsi.flashrsi import create_evaluator
from orbit_rsi.flashrsi.candidate import credentials, solve
from orbit_rsi.flashrsi.feedback import _cli, _native, project, scoring

AVAILABLE = importlib.util.find_spec("flashrsi") is not None
if AVAILABLE:
    from flashrsi.core import Snapshot
    from flashrsi_control.control import Target
    from orbit_rsi.flashrsi.provider import FlashRSIBenchmark


class FeedbackContracts(unittest.TestCase):
    """These checks do not require an external checkout."""

    def test_full_and_native_gepa_guards(self):
        settings = dict(id="full", method="gepa", mode="full", rounds=10,
                        train=100, dev=12, separate_verifies=True)
        def compile_plan(**changes):
            return StructurePlan({**settings, **changes}, methods=("gepa", "opro")).structure

        full = compile_plan()
        baseline = full("gepa-baseline")
        self.assertEqual(baseline["current"], {"solves": 12, "separateVerifies": 12})
        self.assertEqual(baseline["outgoing"], {"kind": "required", "next": {
            "stage": "parent", "gate": "direct", "solves": 100, "separateVerifies": 100}})
        for i in range(10):
            parent = full(f"gepa-{i}-parent")
            self.assertEqual(parent["measurement"], i)
            self.assertEqual(parent["outgoing"]["next"]["gate"], "proposal-or-replay")
            screen = full(f"gepa-{i}-screen")
            self.assertEqual(screen["measurement"], i + 1)
            self.assertEqual(screen["current"]["solves"], 100)
            dev = full(f"gepa-{i}-dev")
            self.assertEqual(dev["measurement"], i + 1)
            self.assertEqual(dev["remainingMeasurements"], 9 - i)
            if i < 9:
                self.assertEqual(screen["outgoing"], {"kind": "conditional"})
                self.assertEqual(dev["outgoing"], baseline["outgoing"])
        self.assertEqual(screen["outgoing"], {"kind": "conditional", "next": {
            "stage": "dev", "gate": "direct", "solves": 12, "separateVerifies": 12}})
        self.assertEqual(dev["outgoing"], {"kind": "terminal"})
        with self.assertRaises(ValueError):
            full("gepa-10-parent")
        native = compile_plan(mode="native", minibatch=3)
        self.assertEqual(native("gepa-0-parent")["outgoing"], {"kind": "conditional"})
        self.assertEqual(native("gepa-0-screen")["current"]["solves"], 3)
        self.assertEqual(native("gepa-1-dev")["outgoing"]["kind"], "conditional")
        for invalid in ({}, {"minibatch": 0}, {"minibatch": 101}):
            with self.assertRaises(ValueError):
                compile_plan(mode="native", **invalid)

    def test_opro_replays_and_native_members(self):
        plan = dict(id="full", method="opro", mode="full", rounds=10,
                    train=14, separate_verifies=False)
        full = StructurePlan(plan, methods=("opro",)).structure
        self.assertEqual(full("opro-baseline")["measurement"], 0)
        self.assertEqual(full("opro-0")["outgoing"], {"kind": "required", "next": {
            "stage": "train", "gate": "proposal-or-replay", "solves": 14, "separateVerifies": 0}})
        self.assertEqual(full("opro-9")["outgoing"], {"kind": "terminal"})
        native = StructurePlan({**plan, "mode": "native"}, methods=("opro",)).structure
        self.assertEqual(native("opro-0")["outgoing"], {"kind": "conditional"})
        self.assertEqual(native("opro-9")["outgoing"], {"kind": "conditional"})

    def test_score_units_use_official_not_primary(self):
        catalog = {
            "metrics": [{"name": "other", "primary": True}],
            "official": {"metric": "score", "unit": "task"},
        }
        self.assertEqual(scoring(catalog, "native"), ("score", None))
        self.assertEqual(scoring(catalog, "unit"), ("score", (0, 100)))
        catalog["official"]["metric"] = "other"
        with self.assertRaisesRegex(ValueError, "range"):
            scoring(catalog, "unit")
        catalog["metrics"][0]["range"] = [-1, 1]
        self.assertEqual(scoring(catalog, "unit"), ("other", (-1, 1)))

    def test_official_feedback_is_revision_bound(self):
        task = SimpleNamespace(task_id="x", metadata={"orbit_benchmark_digest": "pinned"})
        entry = {
            "trial": "t",
            "task": "x",
            "solveRunId": "solve",
            "verifyRunId": "verify",
            "evaluation": "valid",
            "value": 3,
            "verdict": {"score": 1, "maxScore": 2},
        }
        evidence = {
            "agent_trajectory": {
                "pinned": True,
                "status": "available",
                "content": {"session": "r1"},
            },
            "verification": {"by": "runner", "environment": "same"},
            "usage": {"complete": False},
        }

        def query(body):
            self.assertEqual(body["reportRevision"], 1)
            self.assertTrue(body["content"])
            self.assertNotIn("artifacts", body["include"])
            return {
                "job": "job",
                "reportRevision": 1,
                "samples": [{**entry, "position": 0, "method": "h0", "evidence": evidence}],
                "counts": {"planned": 1, "matched": 1, "excluded": {}},
                "nextCursor": None,
            }

        report = {
            "metric": "other",
            "official": {"metric": "score"},
            "revision": 1,
            "methods": [{"method": "h0", "entries": [entry], "official": {"value": 50}}],
        }
        result = EvaluationResult(
            {"job": {"id": "job"}, "report": report, "cleanup": {"complete": True}},
            SimpleNamespace(query_evidence=query),
        )
        (row,) = project([task], result, "h0", "score", (0, 100), None)
        self.assertEqual(row["metrics"]["score"], 0.5)
        self.assertEqual(row["messages"][0]["atif"], {"session": "r1"})
        self.assertEqual(row["messages"][-1]["value"], 50)

    def test_require_native_revision(self):
        with self.assertRaisesRegex(EvaluationError, "changed"):
            _native({"status": "changed", "content": "stale"}, "snapshot", "alpha")

    def test_native_error_is_not_a_finished_empty_answer(self):
        raw = {"status": "error", "output": "", "error_message": "offline failure"}
        data = {"schema": "orbit.flashrsi-trajectories/1", "snapshot_id": "s",
                "trajectories": {"alpha": raw}}
        with self.assertRaisesRegex(EvaluationError, "Target failed"):
            _native({"status": "available", "content": json.dumps(data)}, "s", "alpha")
        raw.update(status="finished", error_message=None)
        row = _native({"status": "available", "content": json.dumps(data)}, "s", "alpha")
        self.assertEqual(row["output"], "")

    def test_shared_costs_and_unpinned_traces_are_not_reused(self):
        trace = {"pinned": False, "status": "available", "content": {"session": 1}}
        usage = {"complete": True, "tasks": ["a", "b"], "tokens": {"input": 7, "output": 2}}
        evidence = {"agent_trajectory": trace, "usage": usage}
        feedback = _cli(evidence)
        self.assertIsNone(feedback["messages"][0]["atif"])
        self.assertFalse(feedback["usage"])
        usage["tasks"].pop()
        trace["pinned"] = True
        self.assertEqual(_cli(evidence)["usage"], {"input_tokens": 7, "output_tokens": 2})
        self.assertTrue(_cli(evidence)["messages"][0]["available"])


class Report(EvaluationResult):
    def samples(self, *, include, content, methods):
        assert content and len(methods) == 1
        for row in self["report"]["methods"][0]["entries"]:
            run = row["solveRunId"]
            data = {
                "verification": {"by": "orbit", "environment": "separate"},
                "usage": {"complete": False, "tasks": [run]},
                "agent_trajectory": {"status": "missing", "pinned": True},
                "solve_feedback": {"status": "available", "content": self["by_run"].get(run)},
            }
            yield {**row, "method": methods[0], "evidence": {k: data[k] for k in include}}


class FakeClient:
    def __init__(self, directory):
        self.work_root = directory
        self.calls = []
        self.receipts = {}
        self.closed = False

    async def evaluate_async(self, body, *, context, checkpoint, intent, prefetch):
        assert prefetch == ()
        by_run = {}
        self.calls.append((body, context))
        candidate = Path(body["methods"][0]["candidate"]["source"])
        entries = []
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
                                "prompt": body["taskPrompts"][identity].get(
                                    "selected", f"Answer with the word {identity}."
                                ),
                            }
                        ],
                    },
                    "workdir": str(self.work_root),
                },
                output,
            )
            by_run[identity] = (output / "flashrsi-trajectories.json").read_text()
            answer = json.loads((output / "answers.json").read_text())["0"]
            value = 100 if answer == identity else 0
            entries.append(
                {
                    "task": identity,
                    "trial": "trial-" + identity,
                    "attempt": 1,
                    "scoring": 2,
                    "verdict": {"metrics": {"nativeExtra": 7}},
                    "evaluation": "valid",
                    "value": value,
                    "solveRunId": identity,
                    "verifyRunId": "verify-" + identity,
                }
            )
        self.result = Report(
            {
                "by_run": by_run,
                "context": context,
                "cleanup": {"complete": True},
                "job": {"id": "explicit-fake", "spec": body},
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
            },
            None,
        )
        if checkpoint:
            checkpoint.mkdir()
            (checkpoint / "ticket.json").touch()
            self.receipts[checkpoint] = (intent, self.result)
        return copy.deepcopy(self.result)

    async def resume_async(self, checkpoint, *, intent):
        previous, result = self.receipts[checkpoint]
        if previous != intent:
            raise EvaluationError("intent changed")
        return copy.deepcopy(result)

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
        self.target = Target({"source_dir": str(source), "llm": {"model_name": "effective-model"}})
        self.client = FakeClient(self.root)
        self.catalog = {
            "benchmarkDigest": "sha256:" + "a" * 64,
            "benchmarkContentDigest": "sha256:" + "b" * 64,
            "capabilities": {
                "candidateProtocol": "orbit.candidate/1",
                "candidateInputKind": "text",
            },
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

    def test_target_error_records_feedback_without_submitting_an_answer(self):
        from flashrsi.core import Trajectory

        task = self.provider._tasks["alpha"]
        error = Trajectory(status="error", error_message="offline failure")
        with patch.object(Target, "run", return_value=error):
            with self.assertRaisesRegex(RuntimeError, "Target failed"):
                asyncio.run(self.provider.evaluate(self.target, [task]))
        output = self.root / "solve-alpha"
        self.assertFalse((output / "answers.json").exists())
        data = json.loads((output / "flashrsi-trajectories.json").read_text())
        self.assertEqual(data["trajectories"]["alpha"]["status"], "error")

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
        self.assertEqual(body["expectedBenchmarkDigest"], self.catalog["benchmarkDigest"])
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

    def test_manifest_preserves_order_and_pins_other_splits_during_recovery(self):
        path = self.root / "roles.json"
        config = {"name": "control", "split_manifest": str(path)}
        ids = {"train": ["beta", "alpha"], "dev": ["gamma"], "test": []}
        path.write_text(json.dumps(ids))
        provider = FlashRSIBenchmark({}, config, self.client, self.catalog)
        self.assertEqual(
            {role: [t.task_id for t in tasks] for role, tasks in provider.load().items()}, ids
        )
        self.assertEqual(provider.dev[0].metadata["source_split"], "dev")

        def run(current):
            return asyncio.run(current.evaluate(self.target, current.train, call_id="batch"))

        original = run(provider)
        self.assertEqual(self.client.calls[0][0]["tasks"], ids["train"])
        path.write_text(json.dumps(ids, sort_keys=True, indent=2))
        self.assertEqual(run(FlashRSIBenchmark({}, config, self.client, self.catalog)), original)
        path.write_text(json.dumps({**ids, "dev": [], "test": ["gamma"]}))
        with self.assertRaisesRegex(EvaluationError, "intent"):
            run(FlashRSIBenchmark({}, config, self.client, self.catalog))
        self.assertEqual(len(self.client.calls), 1)

    def test_manifest_rejects_unsupported_or_overlapping_tasks_and_resampling(self):
        path = self.root / "roles.json"
        self.catalog["tasks"][2]["supported"] = False
        for test, overrides in [(["gamma"], {}), (["alpha"], {}), ([], self.config)]:
            path.write_text(json.dumps({"train": ["alpha"], "dev": [], "test": test}))
            with self.subTest(test=test, overrides=overrides), self.assertRaises(ValueError):
                FlashRSIBenchmark(
                    {}, {"name": "control", "split_manifest": str(path), **overrides},
                    self.client, self.catalog
                )
        self.assertFalse(self.client.calls)

    def test_workspace_cli_only_bundles_the_selected_snapshot_and_manifest_tasks(self):
        path = self.root / "roles.json"
        path.write_text(json.dumps({"train": ["beta"], "dev": [], "test": ["alpha"]}))
        options = {"harness": {"name": "h0", "agent": "custom"}, "bundle_from": "prompts"}
        digest = "sha256:" + "c" * 64
        self.client.check = lambda body: {
            "revisions": {"h0": {"identity": {"exact": True, "digest": digest}}}
        }
        with self.target.snapshot.check_out() as source:
            (source / "prompts").mkdir()
            (source / "prompts" / "system.md").write_text("Edited instructions.")
            snapshot = Snapshot.from_directory(
                source, agent_type="control", component_rules={"prompt": ("**",)}
            )
        for backend in ("docker", "process"):
            self.catalog["capabilities"] = {"methods": ["cli"], "solveBackend": backend}
            provider = FlashRSIBenchmark(
                options, {"name": "control", "split_manifest": str(path)},
                self.client, self.catalog
            )
            provider.load()
            body = provider._request(None, snapshot, provider.train)
            self.assertEqual(body["tasks"], ["beta"])
            self.assertEqual(body["expectedIdentities"], {"h0": digest})
            self.assertNotIn("taskPrompts", body)
            bundle = Path(body["methods"][0]["bundle"])
            self.assertEqual([p.name for p in bundle.iterdir()], ["system.md"])
            self.assertEqual((bundle / "system.md").read_text(), "Edited instructions.")
            with self.assertRaisesRegex(ValueError, "absent"):
                asyncio.run(provider.evaluate(self.target, [self.provider._tasks["gamma"]]))

    def test_cli_execution_bundle_includes_runtime_without_expanding_edit_permissions(self):
        source = self.root / "agent"
        (source / "components.yaml").write_text(
            "prompt: [instructions.md]\ncode: [runtime.py]\n"
        )
        (source / "runtime.py").write_text("print('runtime')\n")
        target = Target({"source_dir": str(source)})
        target.set_scope({"prompt": "rw"})
        self.client.check = lambda body: {
            "revisions": {"h0": {"identity": {"exact": True, "digest": "sha256:" + "c" * 64}}}
        }
        options = {"harness": {"name": "h0", "agent": "custom"}, "bundle_from": "."}
        for scope in ("editing", "execution"):
            provider = FlashRSIBenchmark(
                {**options, "bundle_scope": scope}, self.config, self.client, self.catalog
            )
            provider.load()
            body = provider._request(None, target.snapshot, provider.train)
            bundle = Path(body["methods"][0]["bundle"])
            self.assertEqual((bundle / "runtime.py").is_file(), scope == "execution")
            self.assertTrue((bundle / "instructions.md").is_file())
        with target.snapshot.check_out() as editing:
            self.assertFalse((editing / "runtime.py").exists())
        for invalid in ({"bundle_scope": "execution"}, {**options, "bundle_scope": "all"}):
            with self.assertRaisesRegex(ValueError, "bundle_scope"):
                FlashRSIBenchmark(invalid, self.config, self.client, self.catalog)

    def test_splits_and_per_question_edits_keep_the_same_candidate(self):
        alpha, beta = [self.provider._tasks[name] for name in ("alpha", "beta")]
        changed = replace(alpha, question="Answer with the word beta.")
        for tasks in ([alpha], [beta], [changed, beta]):
            asyncio.run(self.provider.evaluate(self.target, tasks))
        bodies = [body for body, _ in self.client.calls]
        candidates = [body["methods"][0]["candidate"] for body in bodies]
        self.assertEqual(len({item["digest"] for item in candidates}), 1)
        self.assertTrue(all(item["inputKind"] == "text" for item in candidates))
        self.assertNotIn(
            "prompts", json.loads((Path(candidates[0]["source"]) / "config.json").read_text())
        )
        self.assertEqual(bodies[-1]["taskPrompts"]["alpha"]["selected"], changed.question)
        self.assertEqual(set(bodies[0]["taskPrompts"]), {"alpha"})

    def test_reused_source_keeps_the_native_answer_and_trajectory(self):
        task = self.provider._tasks["alpha"]
        asyncio.run(self.provider.evaluate(self.target, [task]))
        body = self.client.calls[0][0]
        harness = {
            "methods": body["methods"],
            "expectedIdentities": {"candidate": "sha256:" + "c" * 64},
        }
        frozen = FlashRSIBenchmark({"harness": harness}, self.config, self.client, self.catalog)
        (row,) = frozen._trajectories([task], self.client.result)
        self.assertEqual(row.output, "alpha")
        self.assertEqual(row.usage["calls"], 0)

    def test_call_id_replays_only_the_same_measurement(self):
        task = self.provider._tasks["alpha"]
        first = asyncio.run(self.provider.evaluate(self.target, [task], call_id="experiment-1"))
        self.assertNotIn("workload", self.client.calls[0][0])
        self.assertNotIn("workload", next(iter(self.client.receipts.values()))[0])
        with patch.object(
            self.provider, "_request", side_effect=AssertionError("must not rebuild")
        ):
            replay = asyncio.run(
                self.provider.evaluate(self.target, [task], call_id="experiment-1")
            )
            self.assertEqual(first, replay)
            with self.assertRaisesRegex(EvaluationError, "intent"):
                asyncio.run(
                    self.provider.evaluate(
                        self.target, [replace(task, question="changed")], call_id="experiment-1"
                    )
                )
        asyncio.run(self.provider.evaluate(self.target, [task], call_id="experiment-2"))
        asyncio.run(self.provider.evaluate(self.target, [task]))
        self.assertEqual(len(self.client.calls), 3)

    def test_framework_schedule_reaches_the_job_and_replay(self):
        options = {"scheduling": {"chain": "gepa", "released_at_ms": 100}}
        provider = FlashRSIBenchmark(options, self.config, self.client, self.catalog)
        task = provider._tasks["alpha"]
        with self.assertRaisesRegex(EvaluationError, "missing scheduling"):
            asyncio.run(provider.evaluate(self.target, [task]))
        provider.scheduling_workload(batch="gepa-1-parent")
        hint = provider.scheduling_workload(batch="gepa-1-screen", proposal="gepa-1", elapsed_ms=31)
        result = asyncio.run(provider.evaluate(self.target, [task], workload=hint, call_id="c1"))
        self.assertEqual(self.client.calls[0][0]["workload"]["progress"]["sumMs"], 31)
        self.assertEqual(self.client.calls[0][0]["workload"]["online"], {
            "stage": "screen", "previous": "gepa-1-parent", "continued": True, "gapMs": 31,
        })
        other = FlashRSIBenchmark(options, self.config, self.client, self.catalog)
        saved = other.scheduling_workload(batch="gepa-1-screen", proposal="gepa-1", elapsed_ms=90)
        self.assertEqual(asyncio.run(other.evaluate(self.target, [task], workload=saved, call_id="c1")),
                         result)
        self.assertEqual(len(self.client.calls), 1)

    def test_gepa_labels_only_resolved_conditional_opportunities(self):
        options = {"scheduling": {"chain": "gepa", "released_at_ms": 100}}
        schedule = FlashRSIBenchmark(options, self.config, self.client, self.catalog).scheduling_workload
        self.assertEqual(schedule(batch="gepa-baseline")["online"], {"stage": "baseline"})
        self.assertEqual(schedule(batch="gepa-0-parent")["online"], {
            "stage": "parent", "previous": "gepa-baseline", "continued": True, "gapMs": 0,
        })
        self.assertEqual(schedule(batch="gepa-1-parent")["online"], {
            "stage": "parent", "previous": "gepa-0-parent", "continued": False,
        })
        schedule(batch="gepa-1-screen", proposal="gepa-1-screen", elapsed_ms=10)
        self.assertEqual(schedule(batch="gepa-2-parent")["online"], {
            "stage": "parent", "previous": "gepa-1-screen", "continued": False,
        })
        schedule(batch="gepa-2-screen", proposal="gepa-2-screen", elapsed_ms=15)
        dev = schedule(batch="gepa-2-dev")
        self.assertEqual(dev["online"], {
            "stage": "dev", "previous": "gepa-2-screen", "continued": True, "gapMs": 0,
        })
        self.assertEqual(dev["progress"]["rounds"], 2)
        self.assertEqual(schedule(batch="gepa-3-parent")["online"], {
            "stage": "parent", "previous": "gepa-2-dev", "continued": True, "gapMs": 0,
        })
        self.assertEqual(schedule(batch="gepa-5-parent")["online"], {
            "stage": "parent", "previous": "gepa-3-parent",
        })

    def test_planned_gepa_preserves_replay_and_expansion(self):
        options = {"scheduling": {"chain": "flash", "released_at_ms": 100,
            "plan": dict(id="full", method="gepa", mode="full", rounds=2,
                         train=1, dev=1, separate_verifies=False)}}
        provider = FlashRSIBenchmark(options, self.config, self.client, self.catalog)
        provider.load()
        schedule = provider.scheduling_workload
        schedule(batch="gepa-baseline")
        schedule(batch="gepa-0-parent")
        replay = schedule(batch="gepa-0-screen")
        self.assertEqual(replay["progress"]["rounds"], 0)
        self.assertEqual(replay["structure"]["measurement"], 1)
        self.assertEqual(schedule(batch="gepa-1-parent")["online"]["continued"], False)
        screen = schedule(batch="gepa-1-screen", proposal="gepa-1-screen", elapsed_ms=11)
        dev = schedule(batch="gepa-1-dev")
        self.assertEqual(dev["progress"], screen["progress"])
        self.assertEqual(dev["structure"]["outgoing"]["kind"], "terminal")
        self.assertNotIn("structure", schedule(batch="test"))
        def run():
            return asyncio.run(provider.evaluate(self.target, provider.dev,
                                                 call_id="flash-gepa-1-dev", workload=dev))
        self.assertEqual(run(), run())
        self.assertEqual(len(self.client.calls), 1)
        self.assertEqual(self.client.calls[0][0]["workload"], dev)

    def test_opro_siblings_share_one_edge_and_heldout_is_excluded(self):
        options = {"scheduling": {"chain": "opro", "released_at_ms": 100,
                   "history": [{"issued_ms": 1, "known_ms": 10, "solve_ms": [7]}]}}
        schedule = FlashRSIBenchmark(options, self.config, self.client, self.catalog).scheduling_workload
        schedule(batch="opro-baseline")
        first = schedule(batch="opro-0", proposal="opro-0", elapsed_ms=17)
        self.assertEqual(first["online"], {
            "stage": "step", "previous": "opro-baseline", "continued": True, "gapMs": 17,
        })
        self.assertEqual(schedule(batch="opro-0", proposal="opro-0", elapsed_ms=19), first)
        for name in ("test", "frozen-test"):
            self.assertEqual(set(schedule(batch=name)), {"chain", "batch", "progress"})
        second = schedule(batch="opro-2", proposal="opro-2", elapsed_ms=45)
        self.assertEqual(second["online"]["previous"], "opro-0")
        self.assertEqual(second["progress"]["sumMs"], 62)

    def test_call_id_binds_progress_even_on_cold_start(self):
        task = self.provider._tasks["alpha"]
        workload = predict_workload([], chain="gepa", batch="screen", as_of_ms=1000,
                                    progress=scheduling_progress([400], released_at_ms=100))
        def invoke():
            return asyncio.run(self.provider.evaluate(
                self.target, [task], call_id="screen-1", workload=workload
            ))
        original = invoke()
        self.assertEqual(invoke(), original)
        workload["progress"]["releasedAtMs"] += 1
        self.assertEqual(self.client.calls[0][0]["workload"]["progress"]["releasedAtMs"], 100)
        with self.assertRaisesRegex(EvaluationError, "intent"):
            invoke()
        self.assertEqual(len(self.client.calls), 1)

    def test_call_id_binds_forecasts_without_changing_the_target_or_context(self):
        task = self.provider._tasks["alpha"]
        workload = {"chain": "gepa", "batch": "screen", "solveMs": 12,
                    "next": {"gapMs": 0, "workMs": 25, "probability": 0.75}}
        def invoke(hints):
            return asyncio.run(self.provider.evaluate(
                self.target, [task], call_id="step-1", workload=hints
            ))
        original = invoke(workload)
        body, context = self.client.calls[0]
        self.assertEqual(body["workload"], workload)
        self.assertNotIn("workload", context)
        self.assertNotIn("workload", body["methods"][0])
        self.assertEqual(invoke(workload), original)
        workload["next"]["probability"] = 0.5
        self.assertEqual(body["workload"]["next"]["probability"], 0.75)
        for changed in (workload, None):
            with self.assertRaisesRegex(EvaluationError, "intent"):
                invoke(changed)
        self.assertEqual(len(self.client.calls), 1)

    def test_normalized_score_keeps_the_raw_official_receipt(self):
        provider = FlashRSIBenchmark(
            {"score_scale": "unit"}, self.config, self.client, self.catalog
        )
        task = provider._tasks["alpha"]
        (row,) = asyncio.run(provider.evaluate(self.target, [task]))
        self.assertEqual(row.metrics["score"], 1)
        receipt = row.messages[-1]
        self.assertEqual(receipt["value"], 100)
        self.assertEqual(receipt["scoring"], 2)
        self.assertEqual(receipt["verification"]["by"], "orbit")
        self.assertEqual(receipt["official"]["value"], 100)

    def test_callback_waits_for_validation(self):
        task = self.provider._tasks["alpha"]
        calls = []
        with (
            patch.object(
                self.provider, "validate_results", side_effect=ValueError("invalid result")
            ),
            self.assertRaisesRegex(ValueError, "invalid result"),
        ):
            asyncio.run(self.provider.evaluate(self.target, [task], on_rollout=calls.append))
        self.assertFalse(calls)

    def test_rrsi_counts_tokens_once(self):
        from flashrsi.algorithms.rrsi import _tokens

        trace = {"status": "missing", "pinned": True}
        usage = {"complete": True, "tasks": ["a"], "tokens": {"input": 7, "output": 2, "cached": 3}}
        evidence = {"usage": usage, "agent_trajectory": trace}
        self.assertEqual(_tokens(_cli(evidence)["usage"]), 9)
        usage["complete"] = False
        self.assertIsNone(_tokens(_cli(evidence)["usage"]))

    def test_gepa_duplicate_padding_is_not_silently_deduplicated(self):
        from flashrsi.algorithms.gepa import GEPA

        config = SimpleNamespace(seed=1, num_epochs=1, reflection_minibatch_size=3)
        train = list(self.provider._tasks.values()) + [
            replace(self.provider._tasks["alpha"], task_id="fourth")
        ]
        _, padded = GEPA._minibatches(SimpleNamespace(config=config), train)
        with self.assertRaisesRegex(ValueError, "unique task ids"):
            asyncio.run(self.provider.evaluate(self.target, padded))
        self.assertFalse(self.client.calls)

    def test_workspace_catalog_rejected_before_starting_a_trial(self):
        self.catalog["capabilities"]["candidateInputKind"] = "workspace"
        with self.assertRaisesRegex(ValueError, "text benchmark"):
            FlashRSIBenchmark({}, self.config, self.client, self.catalog)
        self.assertEqual(self.client.calls, [])

    def test_harbor_cli_keeps_order_partial_rewards_and_missing_trajectory_status(self):
        self.catalog["capabilities"] = {"methods": ["cli"], "solveBackend": "process"}
        self.catalog["metrics"] = [{"name": "resolved", "primary": True}, {"name": "score"}]
        self.catalog["official"].update(unit="sample", errors="fail", failValue=0)
        options = {
            "harness": {"name": "h0", "agent": "custom", "auth": "example"},
            "score_scale": "unit",
        }
        provider = FlashRSIBenchmark(options, self.config, self.client, self.catalog)
        digest = "sha256:" + "e" * 64
        self.client.check = lambda body: {
            "revisions": {"h0": {"identity": {"exact": True, "digest": digest}}}
        }
        tasks = [provider._tasks[key] for key in ("beta", "alpha")]
        workload = {"chain": "opro", "batch": "r2", "solveMs": 40}

        async def evaluate(body, *, context, **kwargs):
            self.assertEqual(body["expectedIdentities"], {"h0": digest})
            self.assertEqual(body["workload"], workload)
            self.assertIsNone(kwargs["intent"])
            rows = [
                {
                    "method": "h0",
                    "trial": task,
                    "task": task,
                    "evaluation": "valid",
                    "value": 0,
                    "verdict": {"score": 0.5 if task == "beta" else 0, "maxScore": 1},
                    "solveRunId": task,
                    "verifyRunId": None,
                }
                for task in reversed(body["tasks"])
            ]
            return Report(
                {
                    "context": context,
                    "by_run": {},
                    "cleanup": {"complete": True},
                    "job": {"id": "job", "spec": body},
                    "trials": [{**e, "id": e["trial"], "outcome": {}} for e in rows],
                    "report": {
                        "metric": "resolved",
                        "official": self.catalog["official"],
                        "revision": 1,
                        "methods": [{"method": "h0", "entries": rows, "official": {"value": 25}}],
                    },
                },
                None,
            )

        self.client.evaluate_async = evaluate
        calls = []
        result = asyncio.run(provider.evaluate(self.target, tasks, on_rollout=calls.append, workload=workload))
        self.assertEqual([r.task for r in result], tasks)
        self.assertEqual([r.metrics["score"] for r in result], [0.5, 0])
        self.assertEqual(result[0].messages[-1]["value"], 50)
        self.assertIsNone(result[0].messages[-1]["verify_run_id"])
        self.assertEqual(len(calls), 1)
        self.assertFalse(result[0].messages[0]["available"])
        with self.assertRaisesRegex(ValueError, "prompt edits"):
            asyncio.run(provider.evaluate(self.target, [replace(tasks[0], question="other")]))

    def test_single_question_id_is_independent_of_benchmark_task_id(self):
        task = self.provider._tasks["alpha"]
        (result,) = asyncio.run(self.provider.evaluate(self.target, [task]))
        output = self.root / "solve-alpha"
        self.assertEqual(json.loads((output / "answers.json").read_text()), {"0": "alpha"})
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
                self.provider._trajectories(tasks, result)
        with self.assertRaises(EvaluationError):
            original["context"]["native_snapshot_id"] = "wrong-snapshot"
            self.provider._trajectories(tasks, original)

    def test_credentials_are_references_and_must_match_effective_config(self):
        with patch.dict(os.environ, {"TEST_MODEL_KEY": "private-value"}):
            value = {"llm": {"api_key": "private-value", "model_name": "visible"}}
            self.assertEqual(
                credentials(value, {"llm.api_key": "TEST_MODEL_KEY"}),
                {"llm": {"api_key": None, "model_name": "visible"}},
            )
            with self.assertRaisesRegex(ValueError, "differs"):
                credentials({"llm": {"api_key": "different"}}, {"llm.api_key": "TEST_MODEL_KEY"})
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
            patch("orbit_rsi.flashrsi.EvaluationClient", return_value=client),
            self.assertRaises(ValueError),
        ):
            asyncio.run(
                create_evaluator({"work_root": str(self.root)}, benchmark_config=self.config)
            )
        self.assertTrue(client.closed)


if __name__ == "__main__":
    unittest.main()
