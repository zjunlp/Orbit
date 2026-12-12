"""Registration checks against an explicit synthetic RoboCasa task registry."""

import contextlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import numpy as np

from orbit_embodied import run_episode, verify_episode
from orbit_embodied.binding import digest, resolve_binding, seed_asset
from orbit_embodied.episode_trajectory import write_trajectory
from orbit_embodied.evidence import seal, write_json
from orbit_embodied.robocasa import (RoboCasaBenchmark, RoboCasaDiffusionBenchmark, RoboCasaXiaomiBenchmark,
                                     check_runtime, task_horizon)

HERE = Path(__file__).resolve().parents[2] / "bench-adapters/embodied"


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_config():
    adapter = load("robocasa_fixture_adapter", "adapter.py")
    with patch.dict(sys.modules, {"adapter": adapter}):
        config = load("robocasa_fixture_config", "benchmarks/robocasa365/configure_robocasa365.py")
    return adapter, config


class RoboCasaRegistrationTests(unittest.TestCase):
    def test_recording_descriptor_names_the_camera_used_for_each_recipe(self):
        left, right = "video.robot0_agentview_left", "video.robot0_agentview_right"
        reference = {"parameters": {"controlHz": 20},
                     "environment": {"tasks": ["task"], "horizons": {"task": 4},
                                     "controlRates": {"task": 5}},
                     "benchmarkProfile": {"observations": {left: {"semantic": "rgb"},
                                                           right: {"semantic": "rgb"}}}}
        with tempfile.TemporaryDirectory() as temporary:
            for recipe, camera, pixels in ((RoboCasaBenchmark, left, "left"),
                                           (RoboCasaDiffusionBenchmark, right, "latest"),
                                           (RoboCasaXiaomiBenchmark, right, "latest")):
                with self.subTest(recipe=recipe):
                    writer = Mock()
                    open_video = Mock(return_value=writer)
                    benchmark = recipe(reference, "task")
                    with patch.dict(sys.modules, {"imageio": SimpleNamespace(get_writer=open_video)}):
                        description = benchmark.start_video(temporary)
                        benchmark.record_frame({left: "left", right: ["old", "latest"]})
                        benchmark.finish_video()
                    self.assertEqual(description, {"path": "video.mp4", "camera": camera, "fps": 5})
                    open_video.assert_called_once_with(str(Path(temporary) / "video.mp4"), fps=5)
                    writer.append_data.assert_called_once_with(pixels)
                    writer.close.assert_called_once_with()

    def test_diffusion_history_and_chunk_stop_follow_native_runner(self):
        observations = {"state.position": {"dtype": "float32"}, "instruction": {"dtype": "string"}}
        reference = {"parameters": {"controlHz": 20, "replanSteps": 8},
                     "environment": {"tasks": ["task"], "horizons": {"task": 16}},
                     "benchmarkProfile": {"observations": observations}}
        for first_success, stop_step in ((1, 16), (7, 8), (8, 16)):
            with self.subTest(first_success=first_success):
                benchmark = RoboCasaDiffusionBenchmark(reference, "task")
                with patch.object(RoboCasaBenchmark, "reset", lambda self, _: self.observation(
                    {"state.position": [0], "instruction": "open the drawer"}
                )):
                    initial = benchmark.reset({})
                np.testing.assert_array_equal(initial["state.position"], [[0], [0]])

                def native_step(_action):
                    benchmark.steps += 1
                    success = benchmark.steps == first_success
                    return ({"state.position": [benchmark.steps], "instruction": "changed"},
                            int(success), False, False, {"success": success})

                with patch.object(benchmark, "step_native_env", native_step):
                    for step in range(1, stop_step + 1):
                        result = benchmark.step(None)
                        np.testing.assert_array_equal(result.observation["state.position"], [[step - 1], [step]])
                        self.assertEqual(result.observation["instruction"], "open the drawer")
                        self.assertEqual(result.terminated, step == stop_step)
                self.assertTrue(benchmark.result()["success"])

    def test_diffusion_evidence_recomputes_stopping_and_accepts_legacy_runs(self):
        profile = {
            "id": "synthetic-history",
            "observations": {"state.position": {"semantic": "fixture", "dtype": "float32", "shape": [2, 1]}},
            "action": {"semantic": "fixture", "shape": [12], "controller": "fixture", "frame": "fixture",
                       "unit": "fixture", "rotation": "fixture", "gripper": "fixture"},
        }
        reference = {"id": "synthetic-diffusion", "parameters": {"controlHz": 20, "replanSteps": 8, "successRule": "any"},
                     "environment": {"protocol": "diffusion-policy", "tasks": ["task"], "horizons": {"task": 16}},
                     "benchmarkProfile": profile}
        content = {"taskId": "task", "benchmarkProfile": reference["id"], "initialStateId": "0",
                   "initialStateDigest": seed_asset(reference, "task"), "environmentSeed": 7, "policySeed": 0,
                   "repetition": 0}
        sample = {**content, "sampleId": digest(content)}
        binding = resolve_binding(profile, profile, {"state.position": "state.position"})
        identity = {"reference": reference, "policy": {"name": "synthetic-policy"},
                    "implementationDigest": "sha256:" + "b" * 64,
                    "execution": {"runId": "synthetic-run", "trialId": "synthetic-trial"}}
        expected = {"sample": sample, "binding": binding, "reference": reference, "policy": identity["policy"],
                    "solveImplementationDigest": identity["implementationDigest"], "evidenceVersion": 4,
                    "solveRunId": "synthetic-run", "executionTrialId": "synthetic-trial"}
        episode_id = "synthetic-trial.attempt"
        policy = SimpleNamespace(replan_steps=8, reset=lambda _: None,
                                 act=lambda _: np.zeros((8, 12), dtype=np.float32), close=lambda: None)

        class Fixture(RoboCasaDiffusionBenchmark):
            def start_video(self, _directory):
                pass

            def record_frame(self, _observation):
                pass

        cases = ((1, None, 16, True), (None, None, 16, True), (7, None, 8, False), (None, 3, 3, False),
                 (15, None, 16, False), (None, 16, 16, False))
        for success_at, done_at, steps, truncated in cases:
            with self.subTest(success_at=success_at, done_at=done_at), tempfile.TemporaryDirectory() as temporary:
                benchmark = Fixture(reference, "task")

                def step_native_env(_action):
                    benchmark.steps += 1
                    success = benchmark.steps == success_at
                    return ({"state.position": [benchmark.steps]}, int(success), benchmark.steps == done_at,
                            False, {"success": success})

                directory = Path(temporary) / "episode"
                with patch.object(RoboCasaBenchmark, "reset", lambda self, _: self.observation({"state.position": [0]})), \
                        patch.object(benchmark, "step_native_env", step_native_env):
                    result = run_episode(benchmark, policy, sample, binding, directory, episode_id, identity)
                path = directory / "actions.jsonl"
                rows = [json.loads(line) for line in path.read_text().splitlines()]
                self.assertEqual(result["steps"], steps)
                self.assertIs(result["success"], success_at is not None)
                self.assertEqual([row["nativeDone"] for row in rows], [i == done_at for i in range(1, steps + 1)])
                self.assertEqual(verify_episode(directory, sample["sampleId"], episode_id, expected), result)
                self.assertIs(json.loads((directory / "initial-state.json").read_text())["state"]["truncated"], False)
                self.assertEqual([row["state"]["truncated"] for row in rows], [False] * (steps - 1) + [truncated])
                timeline = directory / "orbit-trajectory.json"
                write_trajectory(directory, timeline, result, expected, kind="robocasa")
                last = json.loads(timeline.read_text())["samples"][-1]
                self.assertIs(last["truncated"], truncated)
                self.assertIs(last["terminated"], not truncated)

                def save(controls, verdict):
                    path.write_text("".join(json.dumps(row) + "\n" for row in controls))
                    seal(directory, verdict)

                if steps == 16:
                    first = rows[0]
                    save([{**first, "terminated": not first["nativeSuccess"]}],
                         {**result, "steps": 1, "success": first["nativeSuccess"]})
                    with self.assertRaisesRegex(ValueError, "stopping point"):
                        verify_episode(directory, sample["sampleId"], episode_id, expected)
                    save([{**rows[0], "reward": 1 - rows[0]["reward"]}, *rows[1:]], result)
                    with self.assertRaisesRegex(ValueError, "native sparse reward"):
                        verify_episode(directory, sample["sampleId"], episode_id, expected)
                    for suffix in ("npy", "json"):
                        chunks = directory / "chunks"
                        (chunks / ("2." + suffix)).write_bytes((chunks / ("0." + suffix)).read_bytes())
                    save([{**row, "chunk": 2} for row in rows[:8]] + rows[8:], result)
                    with self.assertRaisesRegex(ValueError, "invalid chunk sequence"):
                        verify_episode(directory, sample["sampleId"], episode_id, expected)
                else:
                    save([{**rows[0], "nativeDone": True}, *rows[1:]], result)
                    with self.assertRaisesRegex(ValueError, "stopping point"):
                        verify_episode(directory, sample["sampleId"], episode_id, expected)

                for row in rows:
                    del row["nativeDone"]
                save(rows, result)
                with self.assertRaisesRegex(ValueError, "lacks the native done signal"):
                    verify_episode(directory, sample["sampleId"], episode_id, expected)
                contract_path = directory / "contract.json"
                contract = json.loads(contract_path.read_text())
                write_json(contract_path, {**contract, "version": 2})
                seal(directory, result)
                with self.assertRaisesRegex(ValueError, "another solve Run"):
                    verify_episode(directory, sample["sampleId"], episode_id, expected)
                legacy = {**expected, "evidenceVersion": 2}
                self.assertEqual(verify_episode(directory, sample["sampleId"], episode_id, legacy), result)

    def test_drinkware_observation_is_read_after_opening_the_door(self):
        class Native:
            def __init__(self):
                self.sim = SimpleNamespace(forward=lambda: self.events.append("forward"))
                self.events = []

            def reset(self):
                self.events.append("open door")

            def _get_observations(self, *, force_update):
                if force_update:
                    self.events.append("observe")
                return {"door": "open"}

        native = Native()
        benchmark = object.__new__(RoboCasaBenchmark)
        benchmark.env = SimpleNamespace(unwrapped=SimpleNamespace(env=native),
                                        reset=lambda: (native.reset(), {}))
        self.assertEqual(benchmark.reset_drinkware(), {"door": "open"})
        self.assertEqual(native.events, ["open door", "forward", "observe"])
        self.assertNotIn("reset", vars(native))

    def test_benchmark_only_catalog_freezes_task_groups_and_scene_splits(self):
        adapter, config = load_config()
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            registry = root / "robocasa/utils/dataset_registry.py"
            registry.parent.mkdir(parents=True)
            registry.write_text(
                "ATOMIC_TASK_DATASETS = OrderedDict(Atomic=dict(horizon=100))\n"
                "COMPOSITE_TASK_DATASETS = OrderedDict(Seen=dict(horizon=201), Unseen=dict(horizon=300), "
                "Later=dict(horizon=400))\n"
                "TARGET_TASKS = dict(atomic_seen=['Atomic'], composite_seen=['Seen'], composite_unseen=['Unseen'])\n"
                "LIFELONG_LEARNING_TASKS = dict(lifelong_learning_phase1=list(ATOMIC_TASK_DATASETS.keys()), "
                "lifelong_learning_phase2=['Seen'], lifelong_learning_phase3=['Later'], "
                "lifelong_learning_phase4=['Unseen'])\n"
            )
            assets = root / "assets"
            assets.mkdir()
            (assets / "synthetic.xml").write_text("<synthetic/>")
            argv = ["configure_robocasa365.py", "--robocasa-source", str(root), "--robosuite-source", str(root),
                    "--assets", str(assets), "--benchmark-image", "synthetic", "--benchmark-only"]
            references = {}
            for recipe, split, task_set, expected in (
                ("openpi", "pretrain", "atomic_seen", {"robocasa/Atomic": 100}),
                ("openpi", "pretrain", "composite_seen", {"robocasa/Seen": 201}),
                ("openpi", "target", "composite_seen", {"robocasa/Seen": 201}),
                ("gr00t", "pretrain", "composite_unseen", {"robocasa/Unseen": 300}),
                ("gr00t", "target", "target50", {"robocasa/Atomic": 100, "robocasa/Seen": 201, "robocasa/Unseen": 300}),
                ("diffusion-policy", "pretrain", "composite_seen", {"robocasa/Seen": 201}),
                ("gr00t", "pretrain", "all_tasks",
                 {"robocasa/Atomic": 100, "robocasa/Seen": 201, "robocasa/Unseen": 300, "robocasa/Later": 400}),
                ("gr00t", "pretrain", "lifelong_learning_phase3", {"robocasa/Later": 400}),
                ("gr00t", "pretrain", "lifelong_through_phase3",
                 {"robocasa/Atomic": 100, "robocasa/Seen": 201, "robocasa/Later": 400}),
            ):
                with self.subTest(recipe=recipe, split=split, task_set=task_set):
                    output = root / f"{recipe}-{split}-{task_set}"
                    args = argv + ["--recipe", recipe, "--split", split, "--task-set", task_set,
                                   "--output-dir", str(output)]
                    with patch.object(sys, "argv", args), contextlib.redirect_stdout(io.StringIO()), \
                            patch.object(config, "check_source"), \
                            patch.object(config, "image_id", return_value="sha256:" + "a" * 64):
                        config.main()
                    benchmark = json.loads((output / "benchmark.json").read_text())
                    reference = adapter.reference_profile(benchmark["config"])
                    self.assertEqual(reference, json.loads((output / "reference.json").read_text()))
                    self.assertEqual(reference["id"].split("/")[0] + "-native", benchmark["name"])
                    self.assertEqual(reference["environment"]["tasks"], list(expected))
                    self.assertEqual(reference["environment"]["horizons"], expected)
                    self.assertEqual(reference["environment"]["split"], split)
                    self.assertEqual(reference["scoreUnit"], "task")
                    self.assertEqual(reference["scoreErrors"], "exclude")
                    self.assertNotIn("horizonScale", reference["environment"])
                    self.assertFalse((output / "policy.json").exists())
                    references[recipe, split, task_set] = reference
            self.assertEqual(references["openpi", "pretrain", "atomic_seen"]["id"], "robocasa365-atomic-seen/3")
            diffusion = references["diffusion-policy", "pretrain", "composite_seen"]
            self.assertEqual(diffusion["id"], "robocasa365-composite-seen-diffusion-policy/3")
            self.assertEqual(diffusion["reference"]["robocasa"],
                             references["gr00t", "pretrain", "composite_unseen"]["reference"]["robocasa"])
            self.assertNotEqual(seed_asset(references["openpi", "pretrain", "composite_seen"], "robocasa/Seen"),
                                seed_asset(references["openpi", "target", "composite_seen"], "robocasa/Seen"))

    def test_atomic_template_uses_the_same_native_budget_for_each_recipe(self):
        _, config = load_config()
        template = json.loads((HERE / "profiles/robocasa365-atomic-seen.json").read_text())
        for recipe in ("openpi", "gr00t", "diffusion-policy"):
            with self.subTest(recipe=recipe), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                reference = json.loads(json.dumps(template))
                model = json.loads((HERE / "profiles" / (config.RECIPES[recipe] + ".json")).read_text())
                if recipe == "gr00t":
                    config.groot_reference(reference, model)
                elif recipe == "diffusion-policy":
                    config.diffusion_reference(reference, model)
                self.assertEqual(reference["reference"]["evaluation"]["commit"], model["source"]["commit"])
                environment = reference["environment"]
                names = [task.split("/")[1] for task in environment["tasks"]]
                horizons = list(environment["horizons"].values())
                definitions = [f"{name}=dict(horizon={value})" for name, value in zip(names, horizons)]
                registry = root / "robocasa/utils/dataset_registry.py"
                registry.parent.mkdir(parents=True)
                registry.write_text(f"ATOMIC_TASK_DATASETS = OrderedDict({','.join(definitions)})\n"
                                    "COMPOSITE_TASK_DATASETS = OrderedDict()\n"
                                    f"TARGET_TASKS = dict(atomic_seen={names!r})\n")
                config.set_benchmark_scope(reference, root, "atomic_seen", "pretrain", recipe)
                self.assertEqual(environment["horizons"], template["environment"]["horizons"])
                self.assertEqual(reference["reference"]["robocasa"], template["reference"]["robocasa"])
                self.assertTrue(reference["id"].endswith("/3"))

    def test_custom_budget_only_applies_outside_the_dataset_registry(self):
        registry = SimpleNamespace(ATOMIC_TASK_DATASETS={"Open": {"horizon": 150}},
                                   COMPOSITE_TASK_DATASETS={"Brew": {"horizon": 201}})
        utils = SimpleNamespace(get_task_horizon=lambda name: registry.COMPOSITE_TASK_DATASETS[name]["horizon"])
        with patch.dict(sys.modules, {"robocasa.utils.dataset_registry": registry,
                                      "robocasa.utils.dataset_registry_utils": utils}):
            config = {"customHorizons": {"robocasa/Extra": 201}}
            self.assertEqual(task_horizon("robocasa/Brew", config), 201)
            self.assertEqual(task_horizon("robocasa/Extra", config), 201)
            for name in ("Open", "Brew"):
                config["customHorizons"]["robocasa/" + name] = 201
                with self.assertRaisesRegex(ValueError, "cannot override"):
                    task_horizon("robocasa/" + name, config)
            config["customHorizons"]["robocasa/Extra"] = 202
            with self.assertRaisesRegex(ValueError, "extended task budget"):
                task_horizon("robocasa/Extra", config)

    def test_runtime_rejects_a_stale_simulator_even_with_the_same_registry(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "robocasa/robocasa/prepare_coffee.py"
            path.parent.mkdir(parents=True)
            path.write_text("# synthetic updated rule")
            from orbit_embodied.binding import file_digest
            source = {"files": {"robocasa/prepare_coffee.py": file_digest(path)}, "robosuite": {"files": {}}}
            check_runtime(source, tmp)
            path.write_text("# synthetic old rule")
            with self.assertRaisesRegex(ValueError, "prepare_coffee"):
                check_runtime(source, tmp)
