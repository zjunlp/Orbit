"""Synthetic planning, native dataset handling and paper-level report regressions."""

from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import pickle
import random
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from plan import main as plan
from benchmarks import report_manipulation as report
from benchmarks.cliport.plan_cliport_seeds import dataset_episodes, freeze_resets
from orbit_embodied.binding import digest, reset_seed
from orbit_embodied.cliport import TEST_DATA, demo_goal, profile, start_test_episode
from orbit_embodied.rlbench import verify_rlbench
from run import verify_simulator_assets


class ManipulationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def expand(self, env, *args, name=None):
        ref = {"environment": env, "id": (name or env["kind"]) + "/1"}
        path = self.root / "reference.json"
        path.write_text(json.dumps(ref))
        argv = ["plan.py", "--reference-source", str(self.root), "--reference-file", str(path),
                "--all-tasks", *(args or ("--standard",))]
        with patch.object(sys, "argv", argv), redirect_stdout(StringIO()) as out:
            plan()
        return json.loads(out.getvalue())["items"]

    def test_seeded_budgets_do_not_turn_resets_into_fixed_scenes(self):
        for kind, expected in (("robomimic", 50), ("colosseum-v2", 200)):
            env = {"kind": kind, "tasks": ["a"]}
            rows = self.expand(env, name=kind + "-native")
            self.assertEqual([reset_seed(row, {"environment": env}) for row in rows], list(range(expected)))
            entries = [{"task": row["taskId"], "scene": row, "value": 100} for row in rows]
            self.assertEqual(report.scores(entries, kind + "-native", expected, 0), {"a": [1]})
        env.update(tasks=["a", "b", "c"], unsupported={"b": "Perturbation disabled by the native evaluator",
                                                     "c": "Missing native assets: partnet_mobility/1027"})
        with self.assertRaisesRegex(ValueError, "1027"):
            self.expand(env)
        self.assertEqual(len(self.expand(env, "--all-initial-states")), 200)
        del env["unsupported"]["c"]
        self.assertEqual(len(self.expand(env)), 400)

    def test_rvt_groups_five_rounds_of_the_same_25_demos(self):
        env = {"kind": "rlbench", "protocol": "rvt-test", "tasks": list(map(str, range(18))),
               "initialStateCount": 25}
        items = self.expand(env)
        self.assertEqual(len({row["sampleId"] for row in items}), 2250)
        rows = [{"task": row["taskId"], "scene": {**row, "benchmarkProfile": "rlbench-rvt18-native/2"},
                 "value": 100 if row["repetition"] == 0 else 0} for row in items]
        result = report.rvt(rows)
        self.assertEqual(result["rounds"], [1, 0, 0, 0, 0])
        self.assertAlmostEqual(result["std"], 0.4)
        with self.assertRaisesRegex(ValueError, "incomplete"):
            report.rvt(rows[:-1])

    def test_rlbench_requires_early_stop_or_exact_horizon_and_rvt_only_failures(self):
        sample = {"taskId": "a"}
        reference = {"environment": {"protocol": "rvt-test", "horizon": 2}}
        native = {"task": "a", "success": False}
        first = {"nativeDone": False, "nativeSuccess": False, "reward": 0, "terminated": False, "state": {}}
        final = {**first, "terminated": True, "state": {"truncated": True}}
        verify_rlbench(reference, sample, [first, final], native)
        with self.assertRaisesRegex(ValueError, "horizon"):
            verify_rlbench(reference, sample, [], native)
        with self.assertRaisesRegex(ValueError, "termination"):
            verify_rlbench(reference, sample, [final], native)
        failure = {**native, "planningError": "IKError"}
        stopped = {**final, "nativeDone": True, "state": {"truncated": False}}
        verify_rlbench(reference, sample, [stopped], failure)
        reference["environment"]["protocol"] = "mt100-seeded"
        with self.assertRaisesRegex(ValueError, "planning failure"):
            verify_rlbench(reference, sample, [stopped], failure)

    def test_short_cliport_catalog_is_not_standard(self):
        env = {"kind": "cliport", "tasks": ["a"], "initialStateCounts": {"a": 1}}
        with self.assertRaisesRegex(ValueError, "100 test episodes"):
            self.expand(env)
        env.update(initialStateCounts={"a": 100}, testEpisodes={"a": []})
        with self.assertRaisesRegex(ValueError, "v3 reset"):
            self.expand(env)

    def test_cliport_demo_goal_is_last_frame_and_digest_checked(self):
        root = self.root / "align-test"
        for field in ("action", "color", "depth"):
            (root / field).mkdir(parents=True)
            path = root / field / "000000-10007.pkl"
            path.write_bytes(pickle.dumps([[0, 1, 2], [3, 4, 5]]))
        row, = dataset_episodes(self.root, "align", 1, True)
        self.assertEqual(row["seed"], 10007)
        episodes = {"align": [row]}
        assets = {"target": TEST_DATA, "digest": digest(episodes)}
        env = {"kind": "cliport", "conditioning": "demo", "testEpisodes": episodes, "assets": assets}
        request = {"reference": {"environment": env}}
        verify_simulator_assets([request])
        with self.assertRaisesRegex(ValueError, "goal manifest"):
            verify_simulator_assets([{"reference": {"environment": {**env, "testEpisodes": {}}}}])
        with patch("orbit_embodied.cliport.TEST_DATA", str(self.root)):
            self.assertEqual(demo_goal("align", 0, row)["goal_left_depth"], 4)
            path.write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "frozen goal"):
                demo_goal("align", 0, row)
        fields = profile("native", "push", "demo")["observations"]
        self.assertEqual(len(fields), 12)
        self.assertNotIn("instruction", fields)

    def test_cliport_order_independent_replay_of_sequential_eval_resets(self):
        utils = types.SimpleNamespace(TRAIN_COLORS=["a", "b", "c"], EVAL_COLORS=["d", "e", "f"])

        class SyntheticEnv:
            info = {"lang_goal": "sort"}
            def seed(self, seed):
                pass
            def set_task(self, task):
                pass
            def reset(self):
                random.shuffle(utils.TRAIN_COLORS)
                np.random.shuffle(utils.EVAL_COLORS)
                return {"color": [np.array([random.random()])], "depth": [np.array([np.random.rand()])]}

        modules = {"cliport.utils": types.SimpleNamespace(utils=utils),
                   "cliport": types.SimpleNamespace(tasks=types.SimpleNamespace(
                       names={"a": lambda: types.SimpleNamespace(max_steps=3)}))}
        self.addCleanup(random.setstate, random.getstate())
        self.addCleanup(np.random.set_state, np.random.get_state())
        with patch.dict(sys.modules, modules):
            rows = [{"seed": 10001}, {"seed": 10007}]
            freeze_resets(SyntheticEnv(), "a", rows)
            self.assertGreater(rows[1]["randomWords"], 0)
            for row in reversed(rows):
                start_test_episode(SyntheticEnv(), types.SimpleNamespace(), row["seed"], row)
            with self.assertRaisesRegex(ValueError, "initial RGB-D"):
                start_test_episode(SyntheticEnv(), types.SimpleNamespace(), 10007, {**rows[1], "randomWords": 0})

    @staticmethod
    def rows(profile, tasks, count, seed, value, secondary=0):
        revision = "/4" if profile.startswith("cliport-") else "/1"
        return [{"task": f"{profile}-{task}", "value": value, "secondary": secondary,
                 "sampleRef": f"{profile}:{task}:{i}",
                 "scene": {"benchmarkProfile": profile + revision, "environmentSeed": seed,
                           "initialStateId": str(i), "repetition": 0}}
                for task in range(tasks) for i in range(count)]

    def test_both_profiles_weighted_by_task_and_five_checkpoints(self):
        checkpoints = {step * 5000: self.rows("bigym2-pitch-native", 14, 100, 620000, 0 if step == 1 else 100)
                       + self.rows("bigym2-no-pitch-native", 6, 100, 620000, 0, 1) for step in range(1, 7)}
        result = report.bigym(checkpoints)
        self.assertEqual(result["success"], 0.7)
        self.assertEqual(result["fallRate"], 0.3)
        self.assertEqual(result["se"], 0.0)
        self.assertEqual(result["peakStep"], 10000)
        self.assertEqual(result["final"], 0.7)
        for row in checkpoints[5000]:
            row.update(value=100, secondary=0)
        result = report.bigym(checkpoints)
        self.assertEqual((result["success"], result["peak"], result["peakStep"]), (0.7, 1, 5000))
        checkpoints[5000][0]["sampleRef"] = "changed"
        with self.assertRaisesRegex(ValueError, "identical"):
            report.bigym(checkpoints)
        del checkpoints[10000]
        with self.assertRaisesRegex(ValueError, "consecutive"):
            report.bigym(checkpoints)
        result = report.cliport(self.rows("cliport-language-test-native", 16, 100, 10001, 50)
                                + self.rows("cliport-language-test-push-native", 2, 100, 10001, 0))
        self.assertAlmostEqual(result["meanReward"], 8 / 18)
        result = report.cliport(self.rows("cliport-demo-test-native", 9, 100, 10001, 50)
                                + self.rows("cliport-demo-test-push-native", 1, 100, 10001, 0))
        self.assertAlmostEqual(result["meanReward"], 0.45)
        with self.assertRaisesRegex(ValueError, "sequential reset"):
            report.cliport([{"scene": {"benchmarkProfile": "cliport-language-test-native/3"}}])

    def test_best_checkpoint_per_training_seed_and_eligible_paired_deltas(self):
        good = [dict(row, task="lift") for row in self.rows("robomimic-lift-image-native", 1, 50, 0, 100)]
        poor = [dict(row, value=0) for row in good]
        result = report.robomimic({1: [good, poor], 2: [poor, good], 3: [poor, poor]})
        self.assertAlmostEqual(result["mean"], 2 / 3)
        paired = report.perturbations({"none": {"a": 0.1, "b": 0.095, "c": 0.8},
                                       "color": {"a": 0.2, "b": 1.0, "c": 0.4}})
        self.assertEqual(paired["color"]["eligible"], ["a", "c"])
        self.assertAlmostEqual(paired["color"]["changePercentagePoints"], -15)

    def test_paper_report_requires_distinct_complete_trials_from_three_training_seeds(self):
        samples = self.expand({"kind": "robomimic", "tasks": ["lift"]}, name="robomimic-lift-image-native")
        paths = []
        for run in range(3):
            entries = [{"trial": f"{run}-{i}", "evaluation": "valid", "value": 100 if run == 0 else 0,
                        "sampleRef": row["sampleId"], "task": row["taskId"], "scene": row}
                       for i, row in enumerate(samples)]
            method = {"method": "candidate", "planned": 50, "entries": entries}
            path = self.root / f"seed{run}.json"
            path.write_text(json.dumps({"aggregator": "orbit-report/2", "metric": "score", "methods": [method]}))
            paths.append(str(path))

        def reduce(reports):
            argv = ["report_manipulation.py", "--method", "candidate", "robomimic"]
            for i, path in enumerate(reports):
                argv.extend(["--training-seed", str(i), path])
            with patch.object(sys, "argv", argv), redirect_stdout(StringIO()) as out:
                report.main()
            return json.loads(out.getvalue())

        self.assertAlmostEqual(reduce(paths)["mean"], 1 / 3)
        with self.assertRaisesRegex(ValueError, "three distinct"):
            reduce(paths[:2])
        with self.assertRaisesRegex(ValueError, "reused trial"):
            reduce([paths[0], paths[1], paths[1]])
        with self.assertRaisesRegex(ValueError, "valid scores"):
            path.write_text(path.read_text().replace('"valid"', '"invalid"', 1))
            reduce(paths)


if __name__ == "__main__":
    unittest.main()
