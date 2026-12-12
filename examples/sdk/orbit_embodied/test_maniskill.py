"""ManiSkill tabletop observation contracts with synthetic tensors."""

import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

import numpy as np

from orbit_embodied.binding import resolve_binding, validate_observation
from orbit_embodied.tabletop import ManiSkillBenchmark, ManiSkillTabletopBenchmark

ADAPTER = Path(__file__).resolve().parents[2] / "bench-adapters/embodied"
sys.path.insert(0, str(ADAPTER / "benchmarks/tabletop"))
from configure_maniskill import CATALOG, reference_for


def tensor(array):
    value = MagicMock()
    value[0].cpu().numpy.return_value = array
    return value


class ManiSkillObservationTests(unittest.TestCase):
    def test_plate25_selects_the_frozen_draw_and_checks_the_native_reset(self):
        ref = {"environment": {"kind": "maniskill3", "tasks": ["plate"], "protocol": "full-horizon",
                               "initialStateCounts": {"plate": 16}, "horizon": 80},
               "parameters": {"settleSteps": 0}, "benchmarkProfile": {"action": {"shape": [7]}}}
        benchmark = ManiSkillBenchmark(ref, "plate")
        benchmark.episode_index = 7
        benchmark.env = MagicMock()
        native = benchmark.env.unwrapped
        native.total_num_trials, native.device = 1024, "device"
        native.episode_id.item.return_value = 42
        benchmark.env.reset.return_value = ({}, {})
        torch = MagicMock()
        draws = torch.randint.return_value
        episode = draws.__getitem__.return_value.to.return_value
        episode.item.return_value = 42
        with patch.dict(sys.modules, torch=torch):
            benchmark.reset_env(0)
            generator = torch.Generator.return_value
            generator.manual_seed.assert_called_once_with(0)
            torch.randint.assert_called_once_with(0, 1024, (16,), generator=generator.manual_seed.return_value)
            draws.__getitem__.assert_called_once_with(slice(7, 8))
            benchmark.env.reset.assert_called_once_with(seed=0, options={"episode_id": episode})
            self.assertEqual(benchmark.state({}), {"plateEpisodeId": 42})
            native.episode_id.item.return_value = 41
            with self.assertRaisesRegex(ValueError, "selected RLinf episode"):
                benchmark.reset_env(0)

    def test_native_horizon_preserves_transient_success_and_exposes_last_step(self):
        ref = reference_for("panda", json.loads(CATALOG.read_text())["panda"], None)
        self.assertEqual(ref["parameters"]["successRule"], "any")
        benchmark = ManiSkillTabletopBenchmark(ref, "PushCube-v1")
        benchmark.observation = lambda raw: raw
        actions = iter([({}, 1.0, True, False, {"success": True})] +
                       [({}, 0.0, False, step == 50, {"success": False}) for step in range(2, 51)])
        benchmark.env = SimpleNamespace(step=lambda action: next(actions))
        controls = [benchmark.step(np.zeros(8)) for _ in range(50)]
        self.assertTrue(controls[0].native_done)
        self.assertFalse(any(step.terminated for step in controls[:-1]))
        self.assertTrue(controls[-1].terminated)
        self.assertTrue(benchmark.result()["successOnce"])
        self.assertFalse(benchmark.result()["successAtEnd"])
        benchmark.env = SimpleNamespace(step=lambda action: ({}, 0, False, True, {"success": False}))
        with self.assertRaisesRegex(ValueError, "native horizon"):
            benchmark.step(np.zeros(8))

    def test_hidden_targets_are_required_policy_inputs(self):
        profiles = json.loads(CATALOG.read_text())
        expected = {"PickCube-v1", "PickCubeSO100-v1", "PickCubeWidowXAI-v1",
                    "PickSingleYCB-v1", "TwoRobotPickCube-v1"}
        covered = set()
        for scope, profile in profiles.items():
            ref = reference_for(scope, profile, None)
            native = ref["benchmarkProfile"]
            fields = native["observations"]
            tasks = ref["environment"]["tasks"]
            if not expected.intersection(tasks):
                self.assertNotIn("goal_pos", fields)
                continue
            with self.subTest(scope=scope):
                self.assertEqual(len(tasks), 1)
                task = tasks[0]
                covered.add(task)
                benchmark = ManiSkillTabletopBenchmark(ref, task)
                rgb = np.zeros((128, 128, 3), dtype=np.uint8)
                raw = {"sensor_data": {f["camera"]: {"rgb": tensor(rgb)}
                                       for f in fields.values() if f["semantic"] == "rgb"},
                       "extra": {}}
                goal = np.array([0.1, -0.2, 0.3], dtype=np.float32)
                if task == "TwoRobotPickCube-v1":
                    site = SimpleNamespace(pose=SimpleNamespace(p=tensor(goal)))
                    benchmark.env = SimpleNamespace(unwrapped=SimpleNamespace(goal_site=site))
                else:
                    raw["extra"]["goal_pos"] = tensor(goal)
                binding = resolve_binding(native, native, ref["observationMap"])
                observation = benchmark.observation(raw)
                inputs = {name: observation[source] for name, source in binding["observationMap"].items()}
                validate_observation(inputs, fields)
                np.testing.assert_array_equal(inputs["goal_pos"], goal)
                self.assertEqual(benchmark.state(observation)["goal_pos"], goal.tolist())
                goal[0] = 0.9
                self.assertNotEqual(inputs["goal_pos"][0], benchmark.observation(raw)["goal_pos"][0])
                without_goal = {**native, "observations": {name: field for name, field in fields.items()
                                                          if name != "goal_pos"}}
                with self.assertRaisesRegex(ValueError, "cover exactly"):
                    resolve_binding(native, without_goal, ref["observationMap"])
        self.assertEqual(covered, expected)
