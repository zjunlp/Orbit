"""Synthetic CPU evidence and metadata fixtures, not native simulation."""
import copy
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from orbit_embodied.behavior1k import asset_digest, evidence_report, native_instance, profile, run_native_episode, verify_behavior
from orbit_embodied.binding import digest, resolve_binding
from orbit_embodied.evidence import verify_episode, write_json


class BehaviorTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.reference = {"environment": {"tasks": ["activity"]}}
        self.sample = {"taskId": "activity", "environmentSeed": 0, "initialStateId": "0"}

    def test_public_instances_are_not_random_seeds(self):
        self.assertEqual(native_instance(self.reference, self.sample), 301)
        self.assertEqual(native_instance(self.reference, {**self.sample, "initialStateId": "19"}), 320)
        for changes in ({"environmentSeed": 1}, {"initialStateId": "20"}, {"taskId": "unknown"}):
            with self.assertRaises(ValueError):
                native_instance(self.reference, {**self.sample, **changes})

    def test_public_plan_and_fixed_coverage_are_independent_of_installed_subset(self):
        adapter = Path(__file__).resolve().parent
        spec = importlib.util.spec_from_file_location("configure_behavior",
            adapter / "benchmarks/behavior-1k/configure_behavior.py")
        configure = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(configure)
        source, data = self.root / "upstream", self.root / "data"
        names = [f"activity_{i}" for i in range(100)]
        challenge = source / configure.CHALLENGE
        challenge.parent.mkdir(parents=True)
        challenge.write_text(json.dumps({"tasks": [{"id": name} for name in names]}))
        metadata = data / "2026-challenge-task-instances/metadata"
        metadata.mkdir(parents=True)
        (data / "omnigibson.key").touch()
        (metadata / "B100_task_misc.csv").write_text("Task,Task ID\n" +
            "".join(f"{name},{i}\n" for i, name in enumerate(names)))
        stats = metadata / "task.jsonl"
        details = [json.dumps({"task_name": name, "length": 11}) for name in names]
        path = self.root / "reference.json"
        def plan(selection):
            return json.loads(subprocess.check_output([sys.executable, str(adapter / "plan.py"),
                "--reference-file", str(path), "--reference-source", str(source), "--all-tasks", selection]))["items"]
        with patch.object(configure, "catalog", return_value=names), patch.object(configure, "SOURCE_FILES", ()), \
                patch.object(configure, "asset_digest", return_value="sha256:" + "a" * 64):
            stats.write_text("\n".join(details))
            ref = configure.reference(source, data, "synthetic")
            self.assertEqual(ref["environment"]["horizons"]["activity_1"], 16)
            path.write_text(json.dumps(ref))
            official = plan("--standard")
            self.assertEqual(len(official), 1000)
            self.assertEqual({int(row["initialStateId"]) for row in official}, set(range(10)))
            self.assertEqual(len(plan("--all-initial-states")), 2000)
            stats.write_text(details[0])
            subset = configure.reference(source, data, "synthetic")
            self.assertEqual(subset["scoreCoverage"], {"tasks": names, "perTask": 10,
                                                       "firstStates": True, "environmentSeed": 0, "missingAsZero": True})
            path.write_text(json.dumps(subset))
            self.assertEqual(len(plan("--standard")), 10)

    def test_query_watchdog_covers_the_complete_call_and_never_retries(self):
        import time
        from orbit_embodied.behavior1k import bounded_query
        calls = []
        def delayed():
            calls.append(True)
            time.sleep(0.1)
        with self.assertRaises(TimeoutError):
            bounded_query(delayed, 0.01, TimeoutError)
        self.assertEqual(calls, [True])
        self.assertEqual(bounded_query(lambda: 42, 0.1, TimeoutError), 42)

    def test_native_profile(self):
        semantic = profile()
        self.assertEqual(semantic["action"]["shape"], [23])
        self.assertEqual(len(semantic["action"]["order"]), 23)
        self.assertEqual(len(semantic["observations"]["robot_r1::proprio"]["order"]), 61)
        self.assertEqual(semantic["observations"]["robot_r1::cam_rel_poses"]["order"][0], "left_wrist.x")
        images = [row for row in semantic["observations"].values() if row.get("semantic") == "rgba"]
        self.assertEqual(len(images), 3)
        self.assertTrue(all(row["shape"] == [224, 224, 4] for row in images))

    def test_fingerprint_excludes_key_but_detects_asset_changes(self):
        from orbit_embodied.behavior1k import ASSET_DIRS
        for name in ASSET_DIRS:
            (self.root / name).mkdir()
            (self.root / name / "fixture").write_text(name)
        first = asset_digest(self.root)
        (self.root / "omnigibson.key").write_text("synthetic test key")
        self.assertEqual(asset_digest(self.root), first)
        (self.root / ASSET_DIRS[0] / "fixture").write_text("changed")
        self.assertNotEqual(asset_digest(self.root), first)

    def test_native_runner_emits_evidence_for_the_shared_reference(self):
        reference = {"environment": {"kind": "behavior1k", "tasks": ["activity"], "horizons": {"activity": 10}},
                     "parameters": {"replanSteps": 1}}
        sample = {**self.sample, "sampleId": digest(self.sample)}
        semantic = profile()
        binding = resolve_binding(semantic, semantic, {key: key for key in semantic["observations"]})
        policy = {"connector": "policy-ws", "replanSteps": 1}
        request = {"reference": reference, "referenceDigest": digest(reference), "sample": sample,
                   "binding": binding, "policy": policy, "trialId": "fixture", "episodeId": "fixture.attempt",
                   "implementationDigest": "fixture-sdk"}
        write_json(self.root / "reference.json", reference)
        directory = self.root / "episode"
        # A preflight failure still produces sealed evidence and needs no simulator or model.
        prepare = Mock(side_effect=ValueError("synthetic preflight failure"))
        with patch.dict("os.environ", {"ORBIT_RUN_ID": "fixture-run"}):
            result = run_native_episode(request, directory, Mock(), prepare=prepare)
        self.assertEqual(result["issues"], ["synthetic preflight failure"])
        self.assertFalse(result["valid"])
        expected = {"referenceDigest": request["referenceDigest"], "sample": sample, "binding": binding,
                    "policy": policy, "solveImplementationDigest": request["implementationDigest"],
                    "evidenceVersion": 2, "solveRunId": "fixture-run", "executionTrialId": request["trialId"]}
        self.assertEqual(verify_episode(directory, sample["sampleId"], request["episodeId"], expected), result)

    def test_verification_rejects_native_report_or_raw_action_changes(self):
        import numpy as np
        chunks = self.root / "chunks"
        chunks.mkdir()
        raw = np.ones((1, 23), dtype=np.float64) / 3
        action = raw.astype(np.float32)
        np.save(chunks / "0.npy", action)
        np.save(chunks / "0.raw.npy", raw)
        report = {"task": "activity", "instance_id": 301, "rollout_id": 0, "steps": 1,
                  "success": False, "q_score": {"final": 0.5},
                  "agent_distance": {"base": 0, "left": 1, "right": 0},
                  "normalized_agent_distance": {"base": float("inf"), "left": 2, "right": float("inf")}}
        report = evidence_report(report)
        self.assertEqual(report["normalized_agent_distance"], {"base": None, "left": 2, "right": None})
        write_json(self.root / "behavior-report.json", report)
        controls = [{"chunk": 0, "nativeSuccess": False, "terminated": True, "nativeDone": True,
                     "action": action[0].tolist(), "nativeAction": action[0].tolist(),
                     "state": {"instanceId": 301, "nativeStep": 1, "success": False}}]
        result = {"success": False, "native": {"report": report, "score": 0.5, "instanceId": 301}}
        verify_behavior(self.reference, self.sample, controls, result, self.root)
        self.reference.update(id="behavior1k-2026-r1pro-public/2")
        self.reference["environment"]["horizons"] = {"activity": 10}
        controls[0].update(querySeconds=0.1, simulatorSeconds=0.2)
        controls[0]["state"].update(episodeLength=0, truncated=False)
        verify_behavior(self.reference, self.sample, controls, result, self.root)
        with patch.dict(controls[0], simulatorSeconds=10), self.assertRaisesRegex(ValueError, "deadline"):
            verify_behavior(self.reference, self.sample, controls, result, self.root)
        with patch.dict(controls[0]["state"], truncated=True), self.assertRaisesRegex(ValueError, "timeout"):
            verify_behavior(self.reference, self.sample, controls, result, self.root)
        changed = copy.deepcopy(result)
        changed["native"]["report"]["q_score"]["final"] = 1
        with self.assertRaises(ValueError):
            verify_behavior(self.reference, self.sample, controls, changed, self.root)
        np.save(chunks / "0.raw.npy", np.zeros((1, 23)))
        with self.assertRaises(ValueError):
            verify_behavior(self.reference, self.sample, controls, result, self.root)


if __name__ == "__main__":
    unittest.main()
