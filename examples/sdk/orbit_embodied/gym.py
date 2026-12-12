"""Single native Gymnasium environment, without upstream rollout workers or scheduling."""

from __future__ import annotations

import importlib
from pathlib import Path
import numpy as np

from .binding import reference_horizon, reset_seed, seed_asset
from .driver import StepResult


class GymBenchmark:
    action_size = 7
    settle_steps = 0
    video_camera = None

    def __init__(self, reference, task, *, sample=None):
        self.reference, self.task = reference, task
        config = reference["environment"]
        if task not in config["tasks"]:
            raise ValueError("task is not in the frozen environment catalog")
        self.horizon = reference_horizon(reference, task, sample=sample)
        self.control_hz = config.get("controlRates", {}).get(task, reference["parameters"]["controlHz"])
        self.env, self.video = None, None
        self.success = False
        self.steps = 0
        self.native_action = None
        self._captured_step = None
        self.reset_actions = []

    def reset_seed(self, sample):
        if sample["taskId"] != self.task or sample["initialStateDigest"] != seed_asset(self.reference, self.task):
            raise ValueError("reset recipe differs from the frozen sample plan")
        return reset_seed(sample, self.reference)

    def reset(self, sample):
        seed = self.reset_seed(sample)
        config = self.reference["environment"]
        if "simplerRobot" in config:
            return self.reset_simpler(config, sample, seed)
        module = importlib.import_module(config["registration"])
        getattr(module, config["register"])()
        import gymnasium
        self.env = gymnasium.make(self.task)
        self.capture_native_step()
        observation, _info = self.env.reset(seed=seed)
        return self.observation(observation)

    def reset_simpler(self, config, sample, seed):
        from .simpler import check_rt_camera, make_wrapper, reset_wrapper

        # The fork's small-drawer resets also draw from NumPy's process RNG.
        random_state = np.random.get_state()
        np.random.seed(seed)
        try:
            self.env, options, ray_tracing = make_wrapper(config, self.task, int(sample["initialStateId"]))
            self.capture_native_step()
            observation = reset_wrapper(self.env, seed, options)
            if ray_tracing:
                camera = "overhead_camera" if config["simplerRobot"] == "google" else "3rd_view_camera"
                check_rt_camera(self.env, camera)
            return self.observation(observation)
        finally:
            np.random.set_state(random_state)

    def capture_native_step(self):
        native = self.env.unwrapped
        native = getattr(native, "env", getattr(native, "_env", None))
        if native is None:
            raise ValueError("the frozen wrapper has no native action boundary")
        step = native.step
        self._captured_step = native, step
        def record(action, *args, **kwargs):
            self.native_action = np.asarray(action).tolist()
            return step(action, *args, **kwargs)
        native.step = record

    def observation(self, raw):
        result = {}
        for name, description in self.reference["benchmarkProfile"]["observations"].items():
            value = raw[name]
            result[name] = str(value) if description["dtype"] == "string" else np.asarray(value, dtype=description["dtype"])
        return result

    @staticmethod
    def state(observation):
        return {name: np.asarray(value).tolist() for name, value in observation.items() if name.startswith("state.")}

    def step(self, action):
        keys = self.reference["benchmarkProfile"]["action"]["order"]
        command = {"action." + key: np.asarray(action[index:index + 1]) for index, key in enumerate(keys)}
        raw, reward, done, truncated, info = self.env.step(command)
        success = bool(info["success"])
        self.success = self.success or success
        self.steps += 1
        finished = self.steps % self.reference["parameters"]["replanSteps"] == 0 and self.success
        return StepResult(self.observation(raw), float(reward), bool(done or truncated or finished),
                          success, native_action=self.native_action, truncated=bool(truncated and not done))

    def result(self):
        return {"success": self.success, "source": "native Gymnasium info.success", "task": self.task}

    def start_video(self, directory):
        import imageio
        self.video_camera = self.video_camera or next(
            key for key, field in self.reference["benchmarkProfile"]["observations"].items()
            if field["semantic"] == "rgb")
        path = "video.mp4"
        self.video = imageio.get_writer(str(Path(directory) / path), fps=self.control_hz)
        return {"path": path, "camera": self.video_camera, "fps": self.control_hz}

    def record_frame(self, observation):
        self.video.append_data(observation[self.video_camera])

    def finish_video(self):
        if self.video is not None:
            self.video.close()
            self.video = None

    def close(self):
        if self._captured_step is not None:
            native, step = self._captured_step
            native.step = step
            self._captured_step = None
        if self.env is not None:
            if "simplerRobot" in self.reference["environment"]:
                self.env.env.close()
            else:
                self.env.close()
            self.env = None


class SimplerPolicyTerminationBenchmark(GymBenchmark):
    action_size = 8
    truncated = False
    grasped = None

    def state(self, observation):
        state = {**super().state(observation), "finalSubtask": bool(self.env.env.unwrapped.is_final_subtask()),
                 "truncated": self.truncated}
        if "octo_init_rng" in observation:
            state["octoInitRng"] = int(observation["octo_init_rng"][0])
        if self.grasped is not None:
            state["sourceGrasped"] = self.grasped
        return state

    def step(self, action):
        native = self.env.env
        terminate = bool(action[7] > 0)
        if terminate and not native.unwrapped.is_final_subtask():
            native.unwrapped.advance_to_next_subtask()
            terminate = False
        # The native controller needs a writable buffer. Policy wire arrays can be read-only.
        raw, reward, done, truncated, info = native.step(action[:7].copy())
        self.success, self.truncated = bool(done), bool(truncated)
        env = self.reference.get("environment", {})
        if env.get("simplerPaper") and env["simplerRobot"] == "widowx":
            self.grasped = bool(info["episode_stats"]["is_src_obj_grasped"])
        observation = self.observation(self.env._process_observation(raw))
        return StepResult(observation, float(reward), terminate or self.truncated, self.success,
                          native_action=self.native_action, native_done=self.success, truncated=self.truncated)

    def result(self):
        return {"success": self.success, "source": "native SimplerEnv done", "task": self.task,
                **({"sourceGrasped": self.grasped} if self.grasped is not None else {})}
