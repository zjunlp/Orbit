"""Finite SimplerEnv plans and legacy seed alias handling."""

import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np

from orbit_embodied.binding import check_distinct_resets, reset_seed, seed_asset
from orbit_embodied.evidence import verify_simpler_grid, verify_simpler_termination
from orbit_embodied.gym import SimplerPolicyTerminationBenchmark
from orbit_embodied.simpler import grid_size, initial_state_count, rt_options, scene_at


ADAPTER = Path(__file__).resolve().parents[2] / "bench-adapters/embodied"
sys.path.insert(0, str(ADAPTER / "benchmarks/simpler-env"))
from configure_simpler import SIMPLER, expand_sweeps, reference_for

SWEEPS = json.loads((ADAPTER / "profiles/simpler-sweeps.json").read_text())


class SimplerTests(unittest.TestCase):
    def test_paper_settings_and_report_groups_are_model_specific(self):
        for recipe, sim_hz, width in (("octo", 501, 288), ("rt1", 513, 96)):
            for profile, count in (("google-visual-matching", 864), ("google-variant-aggregation", 1722),
                                   ("widowx-visual-matching", width)):
                with self.subTest(recipe=recipe, profile=profile), patch("configure_simpler.file_digest", return_value="fixture"):
                    ref = reference_for(profile, Path("."), recipe)
                    evaluator = "simpler_env/evaluation/maniskill2_evaluator.py"
                    self.assertEqual(ref["reference"]["files"][SIMPLER + evaluator], SWEEPS["files"][evaluator])
                    env = ref["environment"]
                    scenes = env["simplerScenes"]
                    google = env["simplerRobot"] == "google"
                    fields = ref["benchmarkProfile"]["observations"]
                    self.assertEqual(fields["image"]["shape"], [512 if google else 480, 640, 3])
                    self.assertEqual(ref["policyProfile"]["action"]["shape"], [8])
                    self.assertTrue(env["policyTermination"])
                    self.assertEqual(ref["parameters"]["successRule"], "last")
                    self.assertTrue(ref["scoreGroupOnly"])
                    self.assertEqual(ref.get("scoreGroupMetric"), None if google else "partial_success")
                    self.assertEqual(sum(ref["scoreCoverage"]["counts"].values()), count)
                    self.assertEqual(len(set(ref["scoreGroups"].values())), 5 if google else 4)
                    for task, rows in scenes.items():
                        self.assertEqual(len(set(map(grid_size, rows))), 1)
                        self.assertFalse(any("AltGoogleCamera" in row["env"] for row in rows))
                        if "coke_can" in task and "visual" in profile:
                            self.assertEqual({row["simHz"] for row in rows}, {sim_hz})
                        if not google and recipe == "octo":
                            self.assertEqual([row["octoInitRng"] for row in rows], [0, 2, 4])

    def test_widowx_partial_success_is_separate_from_final_done(self):
        task = "simpler_env_widowx/widowx_carrot_on_plate"
        scenes = expand_sweeps(SWEEPS["profiles"]["widowx-visual-matching"], "widowx", "octo")
        env = {"simplerScenes": scenes, "simplerRobot": "widowx"}
        sample = {"taskId": task, "initialStateId": "24"}
        state = {"sourceGrasped": True, "octoInitRng": 2, "truncated": False}
        controls = [{"nativeDone": done, "nativeSuccess": done, "state": state} for done in (True, False)]
        result = {"task": task, "success": False, "sourceGrasped": True}
        verify_simpler_grid(env, sample, controls, state, result)
        with self.assertRaisesRegex(ValueError, "partial success"):
            verify_simpler_grid(env, sample, controls, state, {**result, "sourceGrasped": False})
        with self.assertRaisesRegex(ValueError, "policy seed"):
            verify_simpler_grid(env, sample, controls, {**state, "octoInitRng": 4}, result)

    def test_native_controller_gets_a_writable_copy_of_wire_actions(self):
        benchmark = SimplerPolicyTerminationBenchmark.__new__(SimplerPolicyTerminationBenchmark)
        benchmark.reference = {"benchmarkProfile": {"observations": {}}}
        benchmark.native_action = None
        action = np.frombuffer(np.arange(8, dtype=np.float32).tobytes(), dtype=np.float32)

        def step(command):
            np.testing.assert_array_equal(command, action[:7])
            self.assertTrue(command.flags.writeable)
            command[0] = 100
            return {}, 0, False, False, {}

        native = SimpleNamespace(step=step, unwrapped=SimpleNamespace(is_final_subtask=lambda: True))
        benchmark.env = SimpleNamespace(env=native, _process_observation=lambda raw: raw)
        self.assertTrue(benchmark.step(action).terminated)
        self.assertEqual(action[0], 0)

    def test_termination_advances_then_stops_on_the_final_subtask(self):
        native = [0] * 7
        initial = {"finalSubtask": False, "truncated": False}
        final = {"finalSubtask": True, "truncated": False}
        advance = {"action": native + [1], "nativeAction": native, "state": final, "terminated": False}
        stop = {**advance, "terminated": True}
        verify_simpler_termination([advance, stop], initial, 200)
        with self.assertRaisesRegex(ValueError, "policy termination protocol"):
            verify_simpler_termination([stop], initial, 200)
        with self.assertRaisesRegex(ValueError, "ended before the horizon"):
            verify_simpler_termination([advance], initial, 200)
        with self.assertRaisesRegex(ValueError, "policy termination protocol"):
            verify_simpler_termination([advance, stop, stop], initial, 200)

    def test_scene_indices_span_each_frozen_sweep(self):
        counts = {
            "google-visual-matching": (11, 1164),
            "google-variant-aggregation": (11, 1992),
            "widowx-visual-matching": (4, 96),
        }
        for profile, families in SWEEPS["profiles"].items():
            with self.subTest(profile=profile):
                scenes = expand_sweeps(families, profile.split("-")[0])
                env = {"simplerScenes": scenes}
                self.assertEqual((len(scenes), sum(initial_state_count(env, task) for task in scenes)), counts[profile])
                for task, settings in scenes.items():
                    start = 0
                    for setting in settings:
                        size = grid_size(setting)
                        self.assertGreater(size, 0)
                        self.assertEqual(scene_at(env, task, start), (setting, 0))
                        self.assertEqual(scene_at(env, task, start + size - 1), (setting, size - 1))
                        start += size
                    with self.assertRaisesRegex(ValueError, "frozen SimplerEnv scene grid"):
                        scene_at(env, task, start)

    def test_denoiser_override_only_changes_ray_traced_settings(self):
        self.assertEqual(rt_options({}, True), {})
        self.assertEqual(rt_options({"rtDenoiser": False}, False), {})
        self.assertEqual(rt_options({"rtDenoiser": False}, True), {"render_config": {"rt_use_denoiser": False}})

    def test_scene_and_random_seed_are_independent(self):
        task = "simpler_env_google/google_robot_move_near"
        legacy = {"environment": {}}
        reference = {"environment": {"simplerScenes": {task: [{}]}}}
        common = {"taskId": task, "policySeed": 0, "repetition": 0}
        first = {**common, "initialStateId": "1", "environmentSeed": 7, "sampleId": "a"}
        second = {**common, "initialStateId": "0", "environmentSeed": 8, "sampleId": "b"}
        self.assertEqual(reset_seed(first), 8)
        self.assertEqual(reset_seed(first, reference), 7)
        self.assertNotEqual(seed_asset(reference, task), seed_asset(legacy, task))
        check_distinct_resets([first, second], reference)
        with self.assertRaisesRegex(ValueError, "same native reset"):
            check_distinct_resets([first, second], legacy)
        with self.assertRaisesRegex(ValueError, "same native reset"):
            check_distinct_resets([first, {**first, "initialStateId": "01", "sampleId": "c"}], reference)


if __name__ == "__main__":
    unittest.main()
