"""Synthetic protocol regressions. Real simulator checks are separate."""

import json
from pathlib import Path
import pickle
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from zipfile import ZipFile

import numpy as np

from orbit_embodied.binding import check_plan_resets, reference_horizon
from orbit_embodied.libero_mem import LiberoMemBenchmark, verify_mem_episode
from orbit_embodied.libero_suites import verify_libero_controls
from orbit_embodied.test_libero_suites import HERE, load


class LiberoProtocolTests(unittest.TestCase):
    def test_standalone_lifelong_and_openpi_are_separate_recipes(self):
        source = load("libero_recipe", "benchmarks/libero/libero_source.py")
        template = json.loads((HERE / "reference.json").read_text())
        standalone = source.standalone_profile(template)
        ref = source.lifelong_profile(standalone, "libero_object", ["libero_object:test"])
        self.assertEqual(ref["horizons"], {"libero_object": 600})
        self.assertEqual(ref["parameters"]["settleSteps"], 5)
        self.assertEqual(ref["parameters"]["replanSteps"], 1)
        self.assertEqual(ref["scoreCoverage"]["perTask"], 20)
        self.assertEqual(ref["scoreUnit"], "task")
        self.assertEqual(ref["benchmarkProfile"]["observations"]["front_rgb"]["shape"], [128, 128, 3])
        self.assertEqual(standalone["benchmarkProfile"]["observations"]["front_rgb"]["shape"], [256, 256, 3])
        self.assertEqual(standalone["horizons"]["libero_object"], 280)
        self.assertEqual(standalone["parameters"]["settleSteps"], 10)
        self.assertNotEqual(template["reference"]["libero"]["commit"], ref["reference"]["libero"]["commit"])

    def test_standard_uses_first_twenty_states_unless_openpi_is_selected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "libero/libero"
            (source / "benchmark").mkdir(parents=True)
            (source / "benchmark/libero_suite_task_map.py").write_text(
                "libero_task_map = {'libero_object': ['synthetic']}\n")
            states = source / "init_files/libero_object"
            states.mkdir(parents=True)
            with ZipFile(states / "synthetic.pruned_init", "w") as asset:
                asset.writestr("archive/data.pkl", pickle.dumps(np.zeros((50, 79)), protocol=2))
            command = [sys.executable, "-S", "-B", str(HERE / "plan.py"), "--libero-source", str(root),
                       "--suite", "libero_object", "--all-tasks", "--standard"]
            for args, count, seed in (([], 20, 10000), (["--reference-file", str(HERE / "reference.json")], 50, 7)):
                rows = json.loads(subprocess.check_output([*command, *args], text=True))["items"]
                self.assertEqual([row["initialStateId"] for row in rows], list(map(str, range(count))))
                self.assertEqual({row["environmentSeed"] for row in rows}, {seed})

    def test_lifelong_zero_gripper_and_first_success(self):
        settle = [{"action": [0] * 7}] * 5
        success = {"nativeSuccess": True, "terminated": True}
        ongoing = {"nativeSuccess": False, "terminated": False}
        verify_libero_controls([ongoing, success], settle, 3, lifelong=True)
        verify_libero_controls([ongoing] * 3, settle, 3, lifelong=True)
        with self.assertRaisesRegex(ValueError, "settle"):
            verify_libero_controls([success], settle, 3, lifelong=False)
        for rows in ([ongoing], [success, ongoing], [{**ongoing, "terminated": True}]):
            with self.assertRaisesRegex(ValueError, "first native done"):
                verify_libero_controls(rows, settle, 3, lifelong=True)

    def test_plus_uses_one_trial_even_in_pooled_registration(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            reference = root / "reference.json"
            reference.write_text(json.dumps({"environment": {"kind": "libero-plus", "suite": "all",
                                                               "protocol": "one-trial"}}))
            sample = {"taskId": "libero_object:variant", "initialStateId": "0", "environmentSeed": 7, "repetition": 0}
            with self.assertRaisesRegex(ValueError, "each variant once"):
                check_plan_resets([sample, {**sample, "environmentSeed": 8}], json.loads(reference.read_text()))
            for selection in (["--initial-state", "0", "--repetitions", "2"],
                              ["--initial-state", "0", "--initial-state", "0"]):
                result = subprocess.run([sys.executable, "-B", str(HERE / "plan.py"), "--reference-file",
                                         str(reference), "--reference-source", str(root), "--all-tasks", *selection],
                                        text=True, capture_output=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("each variant once", result.stderr)

    def test_pro_partial_release_never_falls_back_to_generation(self):
        module = load("pro_config", "benchmarks/libero-pro/configure_libero_pro.py")
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            bddl = root / "assets/bddl_files/libero_10_lan/example.bddl"
            bddl.parent.mkdir(parents=True)
            bddl.write_text("synthetic")
            with self.assertRaisesRegex(ValueError, "160 released"):
                module.copy_release(root / "assets", root / "checked")

    def test_mem_natural_order_and_per_episode_budgets(self):
        module = load("raw_data", "benchmarks/libero-mem/raw_data.py")
        actions = np.zeros((5, 7))
        actions[0, -1] = 1
        actions[2, 1] = 1e-4
        self.assertEqual(module.episode_budget(actions, 10), 23)
        self.assertEqual(module.episode_budget(actions, 30), 30)
        self.assertEqual(module.episode_budget(np.zeros((5, 7)), 10), 25)
        data = {f"demo_{i}": {"states": np.array([[i]]), "actions": actions} for i in range(1, 121)}
        data["demo_1"]["init_state"] = np.array([9])
        episodes = module.extract_episodes(data, 10)
        self.assertEqual(episodes["seen"][0], {"state": [9], "demo": 1, "horizon": 23})
        self.assertEqual([row["demo"] for row in episodes["seen"]], list(range(1, 21)))
        self.assertEqual([row["state"][0] for row in episodes["unseen"]], list(range(101, 121)))

    def test_mem_check_precedes_action_and_success_does_not_stop(self):
        native = Mock(_satisfied_subgoals=[["goal"]], _overshot=False)
        native.get_satisfied_subgoals.return_value = ["goal"]
        calls = []
        native._check_success.side_effect = lambda inc: calls.append(("advance", inc))
        native.sim.data.time = 1
        benchmark = LiberoMemBenchmark.__new__(LiberoMemBenchmark)
        benchmark.full_rollout = True
        benchmark.instruction = "test"
        benchmark.entry = {"subgoals": 1}
        benchmark.env = SimpleNamespace(env=native, step=lambda action: (calls.append("step"), 1, True, {}))
        with patch.object(benchmark, "observation", return_value={}):
            step = benchmark.step(np.zeros(7))
        self.assertEqual(calls, [("advance", True), "step"])
        self.assertTrue(step.native_done)
        self.assertTrue(step.success)
        self.assertFalse(step.terminated)

    def test_mem_end_state_and_progress_are_distinct(self):
        first = ["and", ["on", "bowl_1", "plate_1"]]
        second = ["and", ["on", "bowl_2", "plate_2"]]
        entry = {"subgoals": 2, "instruction": "ordered", "goalBranches": [[first, second]],
                 "episodes": [{"demo": 1, "horizon": 3}, {"demo": 2, "horizon": 5}]}
        reference = {"environment": {"kind": "libero-mem", "protocol": "mem-evaluation", "catalog": {"task": entry}}}
        sample = {"taskId": "task", "initialStateId": "0"}
        self.assertEqual(reference_horizon(reference, "task", sample=sample), 3)
        self.assertEqual(reference_horizon(reference, "task", sample={**sample, "initialStateId": "1"}), 5)
        initial = {"instruction": "ordered", "satisfiedSubgoals": [], "satisfiedPredicates": [], "overshot": False}
        partial = {**initial, "satisfiedSubgoals": ["one"], "satisfiedPredicates": [first]}
        done = {**initial, "satisfiedSubgoals": ["one", "two"], "satisfiedPredicates": [first, second]}
        controls = [{"state": partial, "nativeSuccess": False, "nativeDone": True, "terminated": False},
                    {"state": done, "nativeSuccess": True, "nativeDone": True, "terminated": False},
                    {"state": done, "nativeSuccess": False, "nativeDone": False, "terminated": False}]
        result = {"native": {**done, "completedSubgoals": 2, "totalSubgoals": 2, "success": False, "demo": 1}}
        verify_mem_episode(reference, sample, initial, controls, result)
        with self.assertRaisesRegex(ValueError, "horizon"):
            verify_mem_episode(reference, sample, initial, controls[:2], result)
        controls[1]["terminated"] = True
        with self.assertRaisesRegex(ValueError, "stopping"):
            verify_mem_episode(reference, sample, initial, controls, result)
        controls[1]["terminated"] = False
        controls[-1]["nativeSuccess"] = True
        with self.assertRaisesRegex(ValueError, "native success"):
            verify_mem_episode(reference, sample, initial, controls, result)


if __name__ == "__main__":
    unittest.main()
