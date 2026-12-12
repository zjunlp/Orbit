"""Coverage and seed-plan checks with synthetic RoboTwin inputs."""

from argparse import Namespace
import json
from pathlib import Path
import random
import sys
import tempfile
from types import ModuleType
import unittest
from unittest.mock import Mock, patch

import numpy as np

from orbit_embodied.binding import digest, seed_asset
from orbit_embodied.driver import SampleRejected
from orbit_embodied.robotwin import (
    RoboTwinAbsolutePoseBenchmark, RoboTwinBenchmark, RoboTwinJointChunkBenchmark, setup_native_scene,
)

ADAPTER = Path(__file__).resolve().parents[2] / "bench-adapters/embodied"
sys.path.insert(0, str(ADAPTER / "benchmarks/robotwin"))
import configure_robotwin
import plan_robotwin
import report_robotwin
from reports import load_results


def reference():
    return json.loads((ADAPTER / "profiles/robotwin-demo-clean.json").read_text())


class NativeControlEnvironment:
    eval_success = False

    def __init__(self):
        self.take_action_cnt = 0
        self.render_updates = 0
        self.controllers = []

    def get_instruction(self):
        return "adjust the bottle"

    def _update_render(self):
        self.render_updates += 1

    def get_obs(self):
        self._update_render()
        step = self.take_action_cnt
        frame = np.full((1, 1, 3), self.render_updates, dtype=np.uint8)
        return {"observation": {name: {"rgb": frame} for name in
                                ("head_camera", "left_camera", "right_camera")},
                "joint_action": {"vector": np.full(14, step)},
                "endpose": {"left_endpose": [step, 0, 0, 1, 0, 0, 0], "left_gripper": 0.1,
                            "right_endpose": [step + 1, 0, 0, 1, 0, 0, 0], "right_gripper": 0.2}}

    def take_action(self, _action, *, action_type):
        self.take_action_cnt += 1
        self.controllers.append(action_type)
        self._update_render()


class RobotwinTests(unittest.TestCase):
    def test_batch_closes_native_scenes_on_the_configured_cache_cadence(self):
        profile = reference()
        profile["environment"]["assets"]["digest"] = "sha256:" + "1" * 64
        task = "adjust_bottle"
        sample = {"taskId": task, "environmentSeed": 42, "initialStateId": "0",
                  "initialStateDigest": seed_asset(profile, task)}
        render = ModuleType("sapien.render")
        render.clear_cache = Mock()
        with patch.dict(sys.modules, {render.__name__: render}), \
                patch.object(RoboTwinBenchmark, "_native_args", return_value={"clear_cache_freq": 5}), \
                patch.object(RoboTwinBenchmark, "_instruction"), \
                patch.object(RoboTwinBenchmark, "observation"), \
                patch("orbit_embodied.robotwin.setup_native_scene"):
            for index in (None, *range(11)):
                with self.subTest(batch_index=index):
                    benchmark = RoboTwinBenchmark(profile, task, batch_index=index)
                    env = Mock(step_lim=benchmark.horizon)
                    with patch.object(benchmark, "_expert_scene", return_value=(env, {})) as expert:
                        if index == 4:
                            expert.side_effect = SampleRejected("fixture expert rejection")
                            with self.assertRaises(SampleRejected):
                                benchmark.reset(sample)
                        else:
                            benchmark.reset(sample)
                    benchmark.close()
                    benchmark.close()
                    if index == 4:
                        env.close_env.assert_not_called()
                    else:
                        env.close_env.assert_called_once_with()
                    self.assertEqual(render.clear_cache.call_count, int(index in (4, 9)))
                    render.clear_cache.reset_mock()

            benchmark = RoboTwinBenchmark(profile, task, batch_index=4)
            env = Mock(step_lim=benchmark.horizon)
            with patch.object(benchmark, "_expert_scene", return_value=(env, {})):
                benchmark.reset(sample)
            render.clear_cache.side_effect = RuntimeError("fixture rendering device loss")
            with self.assertRaisesRegex(RuntimeError, "rendering device loss"):
                benchmark.close()
            env.close_env.assert_called_once_with()

    def test_native_pose_controller_reads_live_pose_after_each_control(self):
        pose = RoboTwinAbsolutePoseBenchmark(reference(), "adjust_bottle")
        pose.env = NativeControlEnvironment()
        for step in range(1, 3):
            outcome = pose.step(np.zeros(16))
            np.testing.assert_array_equal(outcome.observation["ee_pose"],
                                          [step, 0, 0, 1, 0, 0, 0, 0.1, step + 1, 0, 0, 1, 0, 0, 0, 0.2])
        self.assertEqual(pose.env.controllers, ["ee", "ee"])

    def test_native_joint_chunk_refreshes_lighting_only_on_replan(self):
        recipe = reference()
        recipe["parameters"]["replanSteps"] = 16
        joint = RoboTwinJointChunkBenchmark(recipe, "adjust_bottle")
        joint.env = NativeControlEnvironment()
        for step in range(1, 17):
            outcome = joint.step(np.zeros(14))
            self.assertEqual(outcome.observation["head_camera"][0, 0, 0], step + (step == 16))
            self.assertEqual(outcome.observation["joint_state"][0], step)
        self.assertEqual(joint.env.controllers, ["qpos"] * 16)

    def test_instruction_uses_native_split_and_is_independent_of_global_rng(self):
        profile = reference()
        benchmark = RoboTwinBenchmark(profile, "adjust_bottle")
        benchmark.seed = 100000
        info = {"object": "bottle"}
        candidates = ["move the bottle", "straighten the bottle", "adjust the bottle"]
        native = ModuleType("generate_episode_instructions")
        native.generate_episode_descriptions = Mock(return_value=[{"seen": candidates, "unseen": ["unseen prompt"]}])
        with patch.dict(sys.modules, {native.__name__: native}):
            prompt = benchmark._instruction(info)
            with patch.object(random, "choice", return_value="global prompt"), \
                    patch.object(np.random, "choice", return_value="global prompt"):
                self.assertEqual(benchmark._instruction(info), prompt)
        self.assertIn(prompt, candidates)
        native.generate_episode_descriptions.assert_called_with(
            "adjust_bottle", [info], profile["environment"]["instructionCount"], seed=100000,
        )

    def test_fast_vla_refreshes_replan_observation_and_keeps_history_at_control_offsets(self):
        profile = reference()
        profile["environment"]["headCameraHistorySteps"] = [17, 8]
        profile["environment"]["assets"]["digest"] = "sha256:" + "1" * 64
        benchmark = RoboTwinBenchmark(profile, "adjust_bottle")
        benchmark.horizon = 100
        env = Mock(step_lim=benchmark.horizon, take_action_cnt=0, eval_success=False)
        env.get_instruction.return_value = "adjust the bottle"
        benchmark.env = env
        frame = np.zeros((1, 1, 3), dtype=np.uint8)
        raw = {"observation": {name: {"rgb": frame} for name in ("head_camera", "left_camera", "right_camera")},
               "joint_action": {"vector": np.zeros(14)}}
        reads = []

        def take_action(_action, *, action_type):
            self.assertEqual(action_type, "qpos")
            env.take_action_cnt += 1

        def get_obs():
            reads.append(env.take_action_cnt)
            frame.fill(len(reads))
            return raw

        env.take_action.side_effect = take_action
        env.get_obs.side_effect = get_obs
        benchmark.observation(env.get_obs())
        action = np.zeros(14)
        for _ in range(50):
            result = benchmark.step(action)
        self.assertFalse(result.terminated)
        self.assertEqual(reads, [*range(51), 50])
        self.assertEqual(result.observation["head_camera"].item(0), 52)
        self.assertEqual(result.observation["head_camera_t_minus_17"].item(0), 34)
        self.assertEqual(result.observation["head_camera_t_minus_8"].item(0), 43)

        for _ in range(50):
            result = benchmark.step(action)
        self.assertTrue(result.terminated)
        self.assertEqual(reads[52:], list(range(51, 101)))

        sample = {"taskId": "adjust_bottle", "environmentSeed": 42, "initialStateId": "0",
                  "initialStateDigest": seed_asset(profile, "adjust_bottle")}
        env.take_action_cnt = 0
        with patch.object(benchmark, "_native_args"), patch.object(benchmark, "_instruction"), \
                patch.object(benchmark, "_expert_scene", return_value=(env, {})), \
                patch("orbit_embodied.robotwin.setup_native_scene"):
            observation = benchmark.reset(sample)
        self.assertEqual(observation["head_camera_t_minus_17"].item(0), 103)
        self.assertEqual(observation["head_camera_t_minus_8"].item(0), 103)

    def test_task_name_instructions_bypass_episode_descriptions(self):
        profile = reference()
        benchmark = RoboTwinBenchmark(profile, "adjust_bottle")
        benchmark.seed = 1
        generator = ModuleType("generate_episode_instructions")
        generator.generate_episode_descriptions = Mock(return_value=[{"seen": ["Episode instruction"]}])
        with patch.dict(sys.modules, {generator.__name__: generator}):
            profile["environment"]["instructionMode"] = "task-name"
            self.assertEqual(benchmark._instruction({}), "adjust bottle")
            generator.generate_episode_descriptions.assert_not_called()
            del profile["environment"]["instructionMode"]
            self.assertEqual(benchmark._instruction({}), "Episode instruction")

    def test_randomized_setups_use_fresh_clutter_bounds(self):
        class NativeEnvironment:
            def __init__(self):
                self.bounds = []

            def setup_demo(self, *, seed, **_settings):
                self.seed = seed
                self.get_cluttered_table()

            def get_cluttered_table(self, xlim=[-0.59, 0.59], ylim=[-0.34, 0.34]):
                xlim[0] += 0.3
                xlim[1] += 0.3
                self.bounds.append((self.seed, xlim, ylim))

        env = NativeEnvironment()
        for _ in range(2):
            setup_native_scene(env, 100000, {"domain_randomization": {"cluttered_table": True}})
            self.assertNotIn("get_cluttered_table", vars(env))
        self.assertEqual(env.bounds[0], env.bounds[1])
        self.assertIsNot(env.bounds[0][1], env.bounds[1][1])
        self.assertEqual(NativeEnvironment.get_cluttered_table.__defaults__, ([-0.59, 0.59], [-0.34, 0.34]))

    def test_suite_registration_freezes_catalog_limits_and_separate_identities(self):
        config = json.loads((ADAPTER / "profiles/robotwin-suites.json").read_text())
        tasks = {"adjust_bottle": 400, **{"synthetic_" + str(i): 401 + i for i in range(49)}}
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config_dir = root / "env_cfg/task_config"
            config_dir.mkdir(parents=True)
            (config_dir / "_eval_step_limit.yml").write_text(
                "".join(f"{task}: {limit}\n" for task, limit in tasks.items()))
            for suite, expected_split in (("demo_clean", "seen"), ("demo_randomized", "unseen")):
                (config_dir / (suite + ".yml")).write_text(f"eval_instruction: {expected_split}\n")
                with self.subTest(suite=suite), patch.object(configure_robotwin, "check_source"), \
                        patch.object(configure_robotwin, "require_image", return_value="synthetic") as image, \
                        patch.object(configure_robotwin, "implementation_digest", return_value="synthetic"), \
                        patch.object(configure_robotwin.subprocess, "run"), \
                        patch.object(configure_robotwin, "file_digest", return_value="synthetic"), \
                        patch.object(configure_robotwin, "tree_digest",
                                     return_value=config["assetDigests"][suite]):
                    args = Namespace(suite=suite, recipe="joint", robotwin_source=root, assets=root,
                                     benchmark_image="synthetic")
                    registration = configure_robotwin.configure_benchmark(args, reference())
                    profile = json.loads(registration["config"]["reference"])
                    environment = profile["environment"]
                    self.assertEqual(registration["name"], "robotwin-" + suite.replace("_", "-") + "-full-native")
                    self.assertEqual(environment["tasks"], list(tasks))
                    self.assertEqual(environment["horizons"], tasks)
                    self.assertEqual(profile["scoreUnit"], "task")
                    self.assertEqual(environment["instructionSplit"], expected_split)
                    self.assertEqual(environment["taskConfigDir"], "env_cfg/task_config")
                    commit = profile["reference"]["evaluation"]["commit"]
                    self.assertEqual(commit, "11702113eb0ef07d57222e2de88770d020b925c5")
                    self.assertEqual(image.call_args.args[1]["sources"], {"robotwin": commit})
                    self.assertEqual("background_texture.zip" in profile["reference"]["assets"]["archives"],
                                     suite == "demo_randomized")

    def test_expert_plan_selects_first_accepted_seeds_in_task_order(self):
        profile = reference()
        profile["environment"]["tasks"].append("beat_block_hammer")
        profile["environment"]["assets"]["digest"] = "synthetic"
        tasks = ["beat_block_hammer", "adjust_bottle"]
        with patch.object(plan_robotwin, "RoboTwinBenchmark") as benchmark:
            benchmark.return_value.expert_accepts.side_effect = lambda seed, _candidate: seed % 2 == 1
            plan = plan_robotwin.sample_plan(profile, tasks, 1, 2, 4)
            self.assertEqual(benchmark.call_count, 2)
            self.assertEqual([item["taskId"] for item in plan["items"]], [tasks[0]] * 2 + [tasks[1]] * 2)
            self.assertEqual([item["initialStateId"] for item in plan["items"]], ["1", "3"] * 2)
            self.assertEqual({item["environmentSeed"] for item in plan["items"]}, {200000})
            self.assertEqual(len({item["sampleId"] for item in plan["items"]}), 4)
            self.assertEqual(plan["digest"], digest(plan["items"]))
            with self.assertRaisesRegex(ValueError, "only 1 of 2 expert-accepted"):
                plan_robotwin.sample_plan(profile, tasks, 1, 2, 3)

    def test_replacement_retains_policy_failures_and_only_moves_past_rejected_experts(self):
        profile = reference()
        profile["environment"]["assets"]["digest"] = "synthetic"
        tasks = ["adjust_bottle"]
        with patch.object(plan_robotwin, "RoboTwinBenchmark") as benchmark:
            check = benchmark.return_value.expert_accepts
            check.side_effect = lambda seed, _candidate: seed % 2 == 1
            original = plan_robotwin.sample_plan(profile, tasks, 0, 2, 6)
            rows = [{"task": item["taskId"], "sampleRef": item["sampleId"], "scene": item,
                     "evaluation": "valid", "value": 0} for item in original["items"]]
            rows[0].update(evaluation="invalid", failure="sample_rejected", value=None)
            check.reset_mock()
            replacement = plan_robotwin.sample_plan(profile, tasks, 0, 2, 6, rows)
            self.assertEqual(check.call_count, 2)
            self.assertEqual(replacement["items"][0], original["items"][1])
            self.assertEqual(replacement["items"][1]["initialStateId"], "5")
            with self.assertRaisesRegex(ValueError, "does not match"):
                plan_robotwin.sample_plan(profile, tasks, 1, 2, 6, rows)
            rows[0]["failure"] = "other"
            with self.assertRaisesRegex(ValueError, "non-expert"):
                plan_robotwin.sample_plan(profile, tasks, 0, 2, 6, rows)

    def test_suite_report_checks_scope_profile_and_valid_attempts(self):
        tasks = json.loads((ADAPTER / "profiles/robotwin-suites.json").read_text())["tasks"]
        self.assertEqual(len(set(tasks)), 50)
        rows = [{"task": task, "sampleRef": f"{task}/{k}", "evaluation": "valid",
                 "value": 100 if k < 77 else 0,
                 "scene": {"initialStateId": str(k), "environmentSeed": 100000, "repetition": 0,
                           "benchmarkProfile": "robotwin-2.0-demo-clean/4"}} for task in tasks for k in range(100)]
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "report.json"
            method = {"method": "fixture", "entries": rows, "planned": len(rows)}
            report = {"aggregator": "orbit-report/2", "metric": "score", "methods": [method]}
            path.write_text(json.dumps(report))
            scores = report_robotwin.suite_scores(load_results(path, "fixture"), "clean", tasks)
            self.assertEqual(set(scores.values()), {77})
            current = dict(report, jobId="fixture", revision=2)
            earlier = dict(current, revision=1, methods=[])
            path.write_text(json.dumps([current, earlier]))
            self.assertEqual(len(load_results(path, "fixture")), 5000)
            path.write_text(json.dumps([current, dict(earlier, jobId="other")]))
            with self.assertRaisesRegex(ValueError, "single job"):
                load_results(path, "fixture")
            with self.assertRaisesRegex(ValueError, "protocol"):
                report_robotwin.suite_scores(rows, "randomized", tasks)
            with self.assertRaisesRegex(ValueError, "100 distinct"):
                report_robotwin.suite_scores(rows[:-1], "clean", tasks)
            rows[0]["scene"]["initialStateId"] = "1"
            with self.assertRaisesRegex(ValueError, "duplicate"):
                report_robotwin.suite_scores(rows, "clean", tasks)
            rows[0]["evaluation"] = "invalid"
            path.write_text(json.dumps(report))
            with self.assertRaisesRegex(ValueError, "valid scores"):
                load_results(path, "fixture")
            rows[0]["sampleRef"] = rows[1]["sampleRef"]
            path.write_text(json.dumps(report))
            with self.assertRaisesRegex(ValueError, "distinct planned"):
                load_results(path, "fixture")

    def test_expert_plan_skips_missing_grasp_pose_but_propagates_other_errors(self):
        action = ModuleType("envs.utils.action")
        exec('def __init__():\n    raise AssertionError("target_pose cannot be None for move action.")', vars(action))
        base_task = ModuleType("envs._base_task")
        base_task.action = action
        exec("def grasp_actor():\n    action.__init__()", vars(base_task))

        env = Mock(plan_success=True)
        env.check_success.return_value = True
        native_task = ModuleType("envs.adjust_bottle")
        native_task.adjust_bottle = lambda: env
        create_actor = ModuleType("envs.utils.create_actor")
        create_actor.UnStableError = type("UnStableError", (Exception,), {})
        profile = reference()
        profile["environment"]["assets"]["digest"] = "synthetic"
        args = {"domain_randomization": {"cluttered_table": False}, "clear_cache_freq": 5}

        def play_once():
            seed = env.setup_demo.call_args.kwargs["seed"]
            if seed == 100000:
                base_task.grasp_actor()
            if seed == 100002:
                action.__init__()
            if seed == 100003:
                raise RuntimeError("CUDA failed")
            return {"info": {}}

        env.play_once.side_effect = play_once
        with patch.dict(sys.modules, {native_task.__name__: native_task, create_actor.__name__: create_actor}), \
                patch.object(RoboTwinBenchmark, "_native_args", return_value=args):
            plan = plan_robotwin.sample_plan(profile, ["adjust_bottle"], 0, 1, 2)
            self.assertEqual([item["initialStateId"] for item in plan["items"]], ["1"])
            benchmark = RoboTwinBenchmark(profile, "adjust_bottle")
            with self.assertRaisesRegex(AssertionError, "target_pose cannot be None"):
                benchmark.expert_accepts(100002, 0)
            with self.assertRaisesRegex(RuntimeError, "CUDA failed"):
                benchmark.expert_accepts(100003, 0)
        self.assertEqual(env.close_env.call_count, 4)


if __name__ == "__main__":
    unittest.main()
