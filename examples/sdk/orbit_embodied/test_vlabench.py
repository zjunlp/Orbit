"""Regression checks for native tracks, resets, and optional VLABench scores."""

import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import numpy as np

from orbit_embodied.binding import check_distinct_resets, reset_seed, seed_asset
from orbit_embodied.vlabench import OPEN_TRACK, TRACKS, VLABenchBenchmark, track_catalog, track_path, verify_vlabench


class VLABenchCatalogTests(unittest.TestCase):
    def test_fixed_and_open_tracks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            configs = root / "VLABench/configs"
            fixed = root / "VLABench" / track_path(TRACKS[1])
            fixed.parent.mkdir(parents=True)
            fixed.write_text(json.dumps({"b": [{}] * 10, "a": [{}] * 50}))
            (configs / "__init__.py").write_text('name2config = {"family": ["b"]}')
            (configs / "task_config.json").write_text('{"family": {"evaluation": {"max_episode_length": 100}}}')
            tasks = root / "VLABench/tasks"
            tasks.mkdir()
            (tasks / "__init__.py").write_text("from VLABench.tasks.hierarchical_tasks import *")
            (tasks / "hierarchical_tasks.py").write_text("".join(
                f'@register.add_task("{name}")\nclass Task: pass\n' for name in ("a", "b", "held_out")
            ))
            self.assertEqual(track_catalog(root, TRACKS[1]), (["b", "a"], {"a": 200, "b": 100}, {"a": 50, "b": 10}))
            self.assertEqual(track_catalog(root, OPEN_TRACK)[0], ["a", "b", "held_out"])
            self.assertFalse(track_catalog(root, OPEN_TRACK)[2])

    def test_cross_task_split_is_frozen_without_training_leakage(self):
        directory = Path(__file__).resolve().parents[2] / "bench-adapters/embodied/benchmarks/vlabench"
        with patch.object(sys, "path", [str(directory), *sys.path]):
            from configure_vlabench import cross_task_split

        tasks = ["a", "b", "c"]
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "split.json"
            valid = {"train": ["a"], "test": ["c", "b"]}
            path.write_text(json.dumps(valid))
            self.assertEqual(cross_task_split(path, tasks), valid)
            for invalid in ([], ["a"], ["b", "b"], ["unknown"]):
                path.write_text(json.dumps({**valid, "test": invalid}))
                with self.assertRaises(ValueError):
                    cross_task_split(path, tasks)

    def test_upstream_fixed_loader_receives_the_indexed_scene_without_compatibility_options(self):
        from orbit_embodied.binding import file_digest
        task = "a"
        path = track_path(TRACKS[1])
        env = Mock()
        env.get_robot_frame_position.return_value = [0, 0, 0]
        loader = Mock(return_value=env)
        modules = {"VLABench": SimpleNamespace(), "VLABench.robots": object(), "VLABench.tasks": object(),
                   "VLABench.envs": SimpleNamespace(TASK_CONFIG={}, ROBOT_CONFIG={}, load_env=loader)}
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / "VLABench"
            (root / path).parent.mkdir(parents=True)
            (root / path).write_text(json.dumps({task: [{"id": 5}, {"id": 2}]}))
            reference = {"environment": {"kind": "vlabench", "track": TRACKS[1], "horizons": {task: 2},
                                         "sceneMode": "upstream", "vlabenchEpisodeCounts": {task: 2}},
                         "reference": {"files": {"VLABench/" + path: file_digest(root / path)}}}
            sample = {"taskId": task, "initialStateId": "1", "initialStateDigest": seed_asset(reference, task),
                      "environmentSeed": 42}
            benchmark = VLABenchBenchmark(reference, task)
            with patch.dict(sys.modules, modules), patch("orbit_embodied.vlabench.NATIVE_ROOT", str(root)), \
                    patch.object(benchmark, "observation"), patch.object(np.random, "seed") as seed:
                benchmark.reset(sample)
                seed.assert_not_called()
                loader.assert_called_once_with(task, episode_config={"id": 2}, random_init=False,
                                               eval=False, run_mode="eval")
                (root / path).write_text("{}")
                with self.assertRaisesRegex(ValueError, "frozen source"):
                    benchmark.reset(sample)
                benchmark.close()
                benchmark.close()
                env.close.assert_called_once()
                env.physics.free.assert_called_once()

    def test_fixed_reset_and_open_seed_aliases(self):
        reference = {"environment": {"kind": "vlabench", "vlabenchEpisodeCounts": {"a": 10}}}
        sample = {"sampleId": "first", "taskId": "a", "initialStateId": "9",
                  "environmentSeed": 42, "policySeed": 0, "repetition": 0}
        self.assertEqual(reset_seed(sample, reference), 51)
        with self.assertRaises(ValueError):
            reset_seed(dict(sample, initialStateId="10"), reference)
        with self.assertRaises(ValueError):
            reset_seed(dict(sample, environmentSeed=43), reference)
        open_track = {"environment": {"kind": "vlabench"}}
        self.assertNotEqual(seed_asset(open_track, "a"), seed_asset(reference, "a"))
        with self.assertRaises(ValueError):
            check_distinct_resets([sample, dict(sample, sampleId="alias", initialStateId="8",
                                               environmentSeed=43)], open_track)


class TrackerScorers:
    def missing_tracker(self, name):
        error = AttributeError(name)
        error.name, error.obj = name, self
        raise error

    def get_task_progress(self):
        self.missing_tracker("target_is_grasped")

    def get_intention_score(self, threshold):
        self.missing_tracker("intention_distance")


class VLABenchScoreTests(unittest.TestCase):
    def test_native_last_and_failed_tracker(self):
        reference = {"environment": {"horizons": {"synthetic": 2}, "sceneMode": "upstream"}}
        benchmark = VLABenchBenchmark(reference, "synthetic")
        benchmark.env = Mock()
        benchmark.env.get_intention_score.return_value = 0.5
        benchmark.env.get_task_progress.side_effect = KeyError("synthetic missing tracker")
        with self.assertRaises(KeyError):
            benchmark.result()
        benchmark.env.get_intention_score.assert_called_once_with(threshold=0.1)
        row = {"action": [0] * 8, "nativeAction": [0] * 9, "nativeDone": False,
               "nativeSuccess": False, "terminated": False}
        sample, native = {"taskId": "synthetic"}, {"task": "synthetic", "success": False}
        verify_vlabench(sample, [row, row], native, 2)
        with self.assertRaisesRegex(ValueError, "timestep"):
            verify_vlabench(sample, [row], native, 2)
        done = dict(row, nativeDone=True, nativeSuccess=True, terminated=True)
        verify_vlabench(sample, [done], dict(native, success=True), 2)
        with self.assertRaisesRegex(ValueError, "timestep"):
            verify_vlabench(sample, [done, row], native, 2)

    def result(self, task, success=True):
        reference = {"environment": {"horizons": {"synthetic": 1}}}
        benchmark = VLABenchBenchmark(reference, "synthetic")
        benchmark.success = success
        benchmark.env = SimpleNamespace(task=task, get_task_progress=task.get_task_progress,
                                        get_intention_score=task.get_intention_score)
        native = SimpleNamespace(LM4ManipBaseTask=TrackerScorers)
        with patch.dict(sys.modules, {"VLABench.tasks.dm_task": native}):
            return benchmark.result()

    def test_delegating_scorers_without_trackers_preserve_the_verdict(self):
        class DelegatingTask(TrackerScorers):
            def get_task_progress(self):
                return super().get_task_progress()

            def get_intention_score(self, threshold):
                return super().get_intention_score(threshold)

        for success in (True, False):
            with self.subTest(success=success):
                result = self.result(DelegatingTask(), success)
                self.assertIs(result["success"], success)
                self.assertEqual(result["metrics"], {})

    def test_condition_progress_survives_an_unavailable_intention_score(self):
        class ConditionTask(TrackerScorers):
            def get_task_progress(self):
                return 0

            def get_intention_score(self, threshold):
                if threshold != 0.1:
                    raise AssertionError("unexpected intention threshold")
                return float("nan")

        self.assertEqual(self.result(ConditionTask())["metrics"], {"progress_score": 0.0})

    def test_unrelated_attribute_error_is_not_suppressed(self):
        class BrokenTask(TrackerScorers):
            def get_task_progress(self):
                self.missing_tracker("conditions")

        with self.assertRaisesRegex(AttributeError, "conditions"):
            self.result(BrokenTask())
