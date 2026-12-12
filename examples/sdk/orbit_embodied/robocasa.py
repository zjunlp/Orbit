"""RoboCasa365 native PandaOmron episodes and their evaluation protocols."""

from collections import deque
from functools import lru_cache
import os
import shutil

import numpy as np

from .assets import tree_digest
from .binding import file_digest
from .driver import StepResult
from .gym import GymBenchmark


RIGHT_VIDEO_CAMERA = "video.robot0_agentview_right"


def check_runtime(source, root="/opt"):
    for package, files in (("robocasa", source["files"]), ("robosuite", source["robosuite"]["files"])):
        for name, expected in files.items():
            if file_digest(os.path.join(root, package, name)) != expected:
                raise ValueError("RoboCasa365 simulator source differs from the frozen reference: " + name)


def task_horizon(task, config):
    from robocasa.utils.dataset_registry import ATOMIC_TASK_DATASETS, COMPOSITE_TASK_DATASETS
    from robocasa.utils.dataset_registry_utils import get_task_horizon

    name = task.split("/", 1)[1]
    custom = config.get("customHorizons", {})
    if task not in custom:
        return get_task_horizon(name)
    if name in ATOMIC_TASK_DATASETS or name in COMPOSITE_TASK_DATASETS:
        raise ValueError("RoboCasa365 cannot override a registered task horizon")
    budget = max(entry["horizon"] for entry in COMPOSITE_TASK_DATASETS.values())
    if custom[task] != budget:
        raise ValueError("RoboCasa365 extended task budget differs from the frozen reference")
    return budget


@lru_cache(maxsize=1)
def prepare_assets(target, view, expected):
    if tree_digest(target) != expected:
        raise ValueError("RoboCasa asset contents differ from the frozen reference")
    # RoboCasa writes transient scaled XML beside each object. Only the directory view is writable.
    shutil.copytree(target, view, copy_function=os.symlink)


class RoboCasaBenchmark(GymBenchmark):
    action_size = 12
    truncated = False

    def reset(self, sample):
        seed = self.reset_seed(sample)
        config = self.reference["environment"]
        assets = config["assets"]
        prepare_assets(assets["target"], assets["view"], assets["digest"])

        import robocasa  # Registers the native Gymnasium environments.
        import gymnasium

        if task_horizon(self.task, config) != self.horizon:
            raise ValueError("RoboCasa task horizon differs from the frozen reference")
        np.random.seed(seed)
        self.env = gymnasium.make(self.task, split=config["split"], seed=self.constructor_seed(seed))
        self.capture_native_step()
        if self.task == "robocasa/DrinkwareConsolidation":
            observation = self.reset_drinkware(seed)
        else:
            observation = self.reset_native(seed)
        self.success, self.steps, self.truncated = False, 0, False
        return self.observation(observation)

    def state(self, observation):
        return {**super().state(observation), "truncated": self.truncated}

    def constructor_seed(self, seed):
        return seed

    def reset_native(self, seed):
        observation, _ = self.env.reset()
        return observation

    def reset_drinkware(self, seed=None):
        native = self.env.unwrapped.env
        reset = native.reset

        def reset_with_observation():
            observation = reset()
            if observation is None:
                # The pinned task opens a cabinet door after reset and drops the returned observation.
                native.sim.forward()
                return native._get_observations(force_update=True)
            return observation

        native.reset = reset_with_observation
        try:
            return self.reset_native(seed)
        finally:
            del native.reset

    def step_native_env(self, action):
        from robocasa.utils.env_utils import convert_action

        result = self.env.step(convert_action(action))
        self.steps += 1
        return result

    def step(self, action):
        raw, reward, done, _, info = self.step_native_env(action)
        native_success = bool(info["success"])
        parameters = self.reference["parameters"]
        if parameters.get("successRule") == "chunk-last-any":
            self.truncated = not done and self.steps == self.horizon
            terminated = bool(done) or self.truncated
            if terminated or self.steps % parameters["replanSteps"] == 0:
                self.success |= native_success
        else:
            self.success = terminated = native_success
        return StepResult(self.observation(raw), float(reward), terminated,
                          native_success, native_action=self.native_action)


class RoboCasaDiffusionBenchmark(RoboCasaBenchmark):
    video_camera = RIGHT_VIDEO_CAMERA

    def reset(self, sample):
        self.previous_observation = {}
        self.previous_success = False
        self.truncated = False
        return super().reset(sample)

    def observation(self, raw):
        current = super().observation(raw)
        history = {}
        for name, value in current.items():
            if isinstance(value, str):
                history[name] = self.previous_observation.setdefault(name, value)
            else:
                history[name] = np.stack((self.previous_observation.get(name, value), value))
                self.previous_observation[name] = history[name][-1].copy()
        return history

    def step(self, action):
        raw, reward, done, _, info = self.step_native_env(action)
        native_success = bool(info["success"])
        self.success |= native_success
        # The upstream runner reads info["success"][0] from the last two control steps.
        chunk_end = self.steps % self.reference["parameters"]["replanSteps"] == 0
        terminated = bool(done or (chunk_end and self.previous_success))
        self.truncated = not terminated and self.steps == self.horizon
        self.previous_success = native_success
        return StepResult(self.observation(raw), float(reward), terminated or self.truncated, native_success,
                          native_action=self.native_action, native_done=bool(done))

    def state(self, observation):
        return {**{name: value[-1].tolist() for name, value in observation.items() if name.startswith("state.")},
                "truncated": self.truncated}

    def record_frame(self, observation):
        self.video.append_data(observation[self.video_camera][-1])


class RoboCasaSeededBenchmark(RoboCasaBenchmark):
    def constructor_seed(self, seed):
        return self.reference["environment"]["environmentSeed"]

    def reset_native(self, seed):
        observation, _ = self.env.reset(seed=seed)
        return observation


class RoboCasaGigaWorldBenchmark(RoboCasaSeededBenchmark):
    def reset_native(self, seed):
        if seed == self.constructor_seed(seed):
            return RoboCasaBenchmark.reset_native(self, seed)
        return super().reset_native(seed)


class RoboCasaXiaomiBenchmark(RoboCasaSeededBenchmark):
    video_camera = RIGHT_VIDEO_CAMERA

    def reset(self, sample):
        self.history = deque(maxlen=7)
        return super().reset(sample)

    def observation(self, raw):
        current = super().observation(raw)
        self.history.append({key: value if isinstance(value, str) else value.copy()
                             for key, value in current.items()})
        offsets = [max(0, len(self.history) - 1 - ago) for ago in (6, 4, 2, 0)]
        return {key: value if isinstance(value, str) else np.stack([self.history[i][key] for i in offsets])
                for key, value in current.items()}

    def step(self, action):
        raw, reward, done, truncated, info = self.step_native_env(action)
        self.success = bool(info.get("success", False))
        native_done = bool(done or truncated)
        return StepResult(self.observation(raw), float(reward), self.success or native_done,
                          self.success, native_action=self.native_action, native_done=native_done,
                          truncated=bool(truncated and not done))

    @staticmethod
    def state(observation):
        return {name: value[-1].tolist() for name, value in observation.items() if name.startswith("state.")}

    def record_frame(self, observation):
        self.video.append_data(observation[self.video_camera][-1])


def verify_robocasa_stopping(controls, horizon, protocol, replan_steps):
    for index, row in enumerate(controls):
        chunk, offset = divmod(index, replan_steps)
        if row["chunk"] != chunk or row["chunkIndex"] != offset:
            raise ValueError("RoboCasa365 control evidence differs from the fixed chunk schedule")
        native_done = False
        if protocol == "xiaomi-robotics-1":
            native_done = row.get("nativeDone")
        stopped = bool(native_done or row["nativeSuccess"])
        if (type(native_done) is not bool or row["terminated"] is not stopped
                or (stopped and index != len(controls) - 1)):
            raise ValueError("RoboCasa365 stopping differs from the native control flags")
    if len(controls) != horizon and not controls[-1]["terminated"]:
        raise ValueError("RoboCasa365 ended before its native stopping condition or horizon")
