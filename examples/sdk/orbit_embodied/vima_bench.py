"""VIMA-Bench test partitions with native multimodal prompts and primitive actions."""

from base64 import b64decode, b64encode

import numpy as np

from .binding import digest, reset_seed
from .driver import StepResult
from .gym import GymBenchmark
from .wire import pack, unpack


VIEWS = ("front", "top")
POSE_FIELDS = (("pose0_position", 2), ("pose0_rotation", 4),
               ("pose1_position", 2), ("pose1_rotation", 4))


def primitive_action(action):
    parts = {}
    offset = 0
    for name, size in POSE_FIELDS:
        parts[name] = np.asarray(action[offset:offset + size], dtype=np.float32)
        offset += size
    return parts


def prompt_context(env):
    assets = {}
    for name, asset in env.prompt_assets.items():
        kind = asset["placeholder_type"]
        info = asset["segm"]["obj_info"]
        # Only object IDs are used by the reference policy's prompt assembly.
        ids = ({"obj_id": int(info["obj_id"])} if kind == "object" else
               [{"obj_id": int(item["obj_id"])} for item in info])
        assets[name] = {"placeholder_type": kind, "rgb": asset["rgb"],
                        "segm": {**{view: asset["segm"][view] for view in VIEWS}, "obj_info": ids}}
    return b64encode(pack({
        "assets": assets,
        "objectIds": [int(key) for key in env.meta_info["obj_id_to_info"]],
        "bounds": env.meta_info["action_bounds"],
    })).decode("ascii")


def unpack_prompt_context(value):
    return unpack(b64decode(value, validate=True))


def reset_scene(env, seed, attempts):
    """Match the VIMA example's reset wrapper, preserving the attempted seeds."""
    for attempt in range(1, attempts + 1):
        try:
            observation = env.reset()
        except Exception as exc:
            if attempt == attempts:
                raise RuntimeError(f"VIMA-Bench reset failed for seeds {seed} through {seed + attempt - 1}: {exc}") from exc
            env.global_seed = env.unwrapped.task.seed + 1
        else:
            if env.meta_info["seed"] != seed + attempt - 1:
                raise ValueError("VIMA-Bench native scene seed differs from the reset sequence")
            return observation, {"resetAttempts": attempt, "sceneSeed": seed + attempt - 1}
    raise ValueError("VIMA-Bench needs at least one reset attempt")


def verify_vima_reset(reference, sample, initial, controls, native):
    attempts = initial.get("resetAttempts")
    if type(attempts) is not int or not 1 <= attempts <= reference["environment"]["maxResetAttempts"]:
        raise ValueError("VIMA-Bench reset count exceeds the frozen limit")
    seed = reset_seed(sample, reference) + attempts - 1
    for state in (initial, native, *(row["state"] for row in controls)):
        if state.get("sceneSeed") != seed or state.get("resetAttempts") != attempts:
            raise ValueError("VIMA-Bench reset evidence differs from the native scene")


class VIMABenchBenchmark(GymBenchmark):
    video_camera = "front_rgb"
    action_size = 12

    def reset(self, sample):
        from vima_bench import PARTITION_TO_SPECS, make

        seed = self.reset_seed(sample)
        partition = self.reference["environment"]["partition"]
        task_kwargs = PARTITION_TO_SPECS["test"][partition][self.task]
        self.env = make(self.task, task_kwargs=task_kwargs, modalities=["segm", "rgb"],
                        seed=seed, hide_arm_rgb=False)
        if self.env.task.oracle_max_steps + 2 != self.horizon:
            raise ValueError("VIMA-Bench horizon differs from the frozen test partition")
        self.success, self.steps = False, 0
        attempts = self.reference["environment"].get("maxResetAttempts", 1)
        observation, self.reset_info = reset_scene(self.env, seed, attempts)
        self.prompt = self.env.prompt
        self.context = prompt_context(self.env)
        self.context_digest = digest([self.prompt, self.context])
        return self.observation(observation)

    def observation(self, native):
        return {**{view + "_rgb": native["rgb"][view] for view in VIEWS},
                **{view + "_segm": native["segm"][view] for view in VIEWS},
                "ee": np.asarray([native["ee"]], dtype=np.uint8), "instruction": self.prompt,
                "prompt_context": self.context}

    def record_frame(self, observation):
        self.video.append_data(np.moveaxis(observation[self.video_camera], 0, -1))

    def state(self, observation):
        return {"promptDigest": self.context_digest, "endEffector": int(observation["ee"][0]), **self.reset_info}

    def step(self, action):
        native = primitive_action(action)
        observation, reward, done, info = self.env.step(native)
        self.steps += 1
        self.success = bool(info["success"])
        truncated = not done and self.steps == self.horizon
        return StepResult(self.observation(observation), float(reward), bool(done) or truncated,
                          self.success, native_action=np.concatenate(list(native.values())).tolist(),
                          native_done=bool(done), truncated=truncated)

    def result(self):
        return {"success": self.success, "source": "VIMA-Bench task success", "task": self.task, **self.reset_info}
