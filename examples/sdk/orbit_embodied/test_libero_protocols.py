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


if __name__ == "__main__":
    unittest.main()
