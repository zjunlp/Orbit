"""Native Gymnasium episodes for the pinned ManiSkill3 and Meta-World recipes."""

from functools import lru_cache, partial
from importlib.metadata import version
import json
from pathlib import Path

import numpy as np

from .binding import reference_horizon, reset_seed, seed_asset
from .assets import tree_digest
from .driver import StepResult


MANISKILL_VERSION = "3.0.1"
METAWORLD_VERSION = "3.1.2"
METAWORLD_MUJOCO_VERSION = "3.3.0"
MT50_CACHE = Path("/opt/mt50-seed0.json")


class TabletopBenchmark:
    video_camera = "front_rgb"

    def __init__(self, reference, task):
        self.reference, self.task = reference, task
        self.config = reference["environment"]
        if task not in self.config["tasks"]:
            raise ValueError("task is outside the frozen native catalog")
        self.action_size = reference["benchmarkProfile"]["action"]["shape"][0]
        self.horizon = reference_horizon(reference, task)
        self.settle_steps = reference["parameters"]["settleSteps"]
        self.env, self.video = None, None
        self.success = False
        self.success_once = False
        self.steps = 0
        self.episode_return = 0.0
        self.reset_actions = []

    def reset(self, sample):
        if sample["taskId"] != self.task or sample["initialStateDigest"] != seed_asset(self.reference, self.task):
            raise ValueError("native reset differs from the frozen sample")
        seed = reset_seed(sample, self.reference)
        self.episode_index = int(sample["initialStateId"])
        self.env = self.make_env(seed)
        raw, _ = self.reset_env(seed)
        for step in range(self.settle_steps):
            action = np.zeros(self.action_size, dtype=np.float32)
            raw, reward, terminated, _, _ = self.env.step(action)
            self.reset_actions.append({"phase": "settle", "step": step, "action": action.tolist(),
                                       "reward": float(reward), "terminated": bool(terminated)})
        return self.observation(raw)

    def reset_env(self, seed):
        return self.env.reset(seed=seed)

    def step(self, action):
        raw, reward, terminated, truncated, info = self.env.step(np.asarray(action, dtype=np.float32))
        self.steps += 1
        self.episode_return += float(reward)
        self.success = bool(info["success"])
        if self.config.get("protocol") == "full-horizon":
            if bool(truncated) != (self.steps == self.horizon):
                raise ValueError("ManiSkill truncation differs from the native horizon")
            self.success_once |= self.success
            return StepResult(self.observation(raw), float(reward), bool(truncated), self.success,
                              native_done=bool(terminated), truncated=bool(truncated))
        return StepResult(self.observation(raw), float(reward), bool(terminated or truncated or self.success),
                          self.success, truncated=bool(truncated and not terminated))

    def result(self):
        if self.config.get("protocol") == "full-horizon":
            return {"source": "native Gymnasium info.success", "task": self.task, "success": self.success_once,
                    "successOnce": self.success_once, "successAtEnd": self.success}
        return {"success": self.success, "source": "native Gymnasium info.success", "task": self.task}

    @staticmethod
    def state(observation):
        return {"state": observation["state"].tolist()} if "state" in observation else {}

    def start_video(self, directory):
        import imageio
        path, fps = "video.mp4", self.config["controlHz"]
        self.video = imageio.get_writer(str(Path(directory) / path), fps=fps)
        return {"path": path, "camera": self.video_camera, "fps": fps}

    def record_frame(self, observation):
        self.video.append_data(observation[self.video_camera])

    def finish_video(self):
        if self.video is not None:
            self.video.close()
            self.video = None

    def close(self):
        if self.env is not None:
            self.env.close()


def check_maniskill_assets(target, expected):
    if tree_digest(target) != expected:
        raise ValueError("ManiSkill task asset digest mismatch")


def check_plate25_runtime(config):
    if "version" in config and version("mani_skill") != config["version"]:
        raise ValueError("ManiSkill package differs from the frozen Plate-25 recipe")
    assets = config["assets"]
    check_maniskill_assets(assets["target"], assets["digest"])


class ManiSkillBenchmark(TabletopBenchmark):
    def __init__(self, reference, task, *, prepare_runtime=None):
        super().__init__(reference, task)
        self.prepare_runtime = prepare_runtime if prepare_runtime is not None else partial(check_plate25_runtime, self.config)

    def make_env(self, _seed):
        self.prepare_runtime()
        import gymnasium as gym
        import orbit_maniskill_task  # noqa: F401
        return gym.make(self.task, num_envs=1, obs_mode="rgb+segmentation",
                        control_mode="arm_pd_ee_target_delta_pose_align2_gripper_pd_joint_pos",
                        sim_backend="gpu", sim_config={"sim_freq": 500, "control_freq": 5},
                        sensor_configs={"shader_pack": "default"}, render_mode="all",
                        obj_set=self.config.get("objectSet", "train"), use_multiple_plates=False)

    def reset_env(self, seed):
        if self.config.get("protocol") != "full-horizon":
            return super().reset_env(seed)
        import torch

        native = self.env.unwrapped
        generator = torch.Generator().manual_seed(seed)
        count = self.config["initialStateCounts"][self.task]
        ids = torch.randint(0, native.total_num_trials, (count,), generator=generator)
        episode = ids[self.episode_index:self.episode_index + 1].to(native.device)
        raw, info = self.env.reset(seed=seed, options={"episode_id": episode})
        self.plate_id = int(episode.item())
        if int(native.episode_id.item()) != self.plate_id:
            raise ValueError("Plate-25 did not load the selected RLinf episode")
        return raw, info

    def state(self, observation):
        return {"plateEpisodeId": self.plate_id} if hasattr(self, "plate_id") else {}

    def observation(self, raw):
        return {"front_rgb": raw["sensor_data"]["3rd_view_camera"]["rgb"][0].cpu().numpy(),
                "instruction": self.env.unwrapped.get_language_instruction()[0]}


@lru_cache(maxsize=1)
def mt50_tasks(seed):
    import metaworld
    from metaworld.wrappers import _deserialize_task

    if seed == 0 and MT50_CACHE.is_file():
        return [_deserialize_task(row) for row in json.loads(MT50_CACHE.read_text())]
    return metaworld.MT50(seed=seed).train_tasks


class MetaWorldBenchmark(TabletopBenchmark):
    def __init__(self, reference, task):
        super().__init__(reference, task)
        self.state_only = "front_rgb" not in reference["benchmarkProfile"]["observations"]
        self.mt50 = self.config.get("protocol") == "mt50"

    def make_env(self, seed):
        for package, key in (("metaworld", "version"), ("mujoco", "mujocoVersion")):
            if key in self.config and version(package) != self.config[key]:
                raise ValueError(f"{package} package differs from the frozen Meta-World recipe")
        import gymnasium as gym
        import metaworld

        camera = {}
        if not self.state_only:
            height, width, _ = self.reference["benchmarkProfile"]["observations"]["front_rgb"]["shape"]
            camera = dict(render_mode="rgb_array", camera_id=2, width=width, height=height)
        if self.mt50:
            from metaworld.env_dict import MT50_V3

            tasks = [task for task in mt50_tasks(seed) if task.env_name == self.task]
            if len(tasks) != 50 or set(MT50_V3) != set(self.config["tasks"]):
                raise ValueError("MT50 goals or task names differ from the native suite")
            # Use the same constructor and seeded random draws as make_mt_envs('MT50').
            env = metaworld._init_each_env(MT50_V3[self.task], tasks, seed=seed, terminate_on_success=True,
                                           use_one_hot=self.state_only, env_id=list(MT50_V3).index(self.task),
                                           num_tasks=50, **camera)
            try:
                if env.unwrapped.max_path_length != self.horizon:
                    raise ValueError("MT50 horizon differs from the pinned environment")
                draw_goal = env.get_wrapper_attr("_set_random_task")
                for _ in range(self.episode_index):
                    draw_goal()
            except Exception:
                env.close()
                raise
        else:
            env = gym.make("Meta-World/MT1", env_name=self.task, seed=seed, disable_env_checker=True, **camera)
        if not self.state_only:
            env.unwrapped.model.cam_pos[2] = [0.75, 0.075, 0.7]
        return env

    def result(self):
        return {**super().result(), "episodeReturn": self.episode_return}

    def start_video(self, directory):
        if not self.state_only:
            return super().start_video(directory)

    def record_frame(self, observation):
        if not self.state_only:
            super().record_frame(observation)

    def observation(self, raw):
        if self.state_only:
            return {"state": raw}
        return {"front_rgb": np.ascontiguousarray(self.env.render()[::-1, ::-1]),
                "state": np.asarray(raw[:4], dtype=np.float32),
                "instruction": self.config["instructions"][self.task]}


class ManiSkillTabletopBenchmark(TabletopBenchmark):
    def __init__(self, reference, task, *, prepare_runtime=None):
        super().__init__(reference, task)
        self.prepare_runtime = prepare_runtime

    def make_env(self, _seed):
        import gymnasium as gym
        import mani_skill.envs  # noqa: F401
        from mani_skill.utils.assets import DATA_GROUPS, is_data_source_downloaded
        from mani_skill.utils.registration import REGISTERED_ENVS
        from mani_skill.utils.wrappers.flatten import FlattenActionSpaceWrapper

        if version("mani_skill") != self.config["version"]:
            raise ValueError("ManiSkill package differs from the frozen tabletop recipe")
        assets = self.config.get("assets")
        if assets:
            if self.prepare_runtime is None:
                check_maniskill_assets(assets["target"], assets["digest"])
            else:
                self.prepare_runtime()
            asset_source = self.config["assetSource"]
            if not all(is_data_source_downloaded(key) for key in DATA_GROUPS.get(asset_source, (asset_source,))):
                raise ValueError("ManiSkill asset source is incomplete: " + asset_source)
        profile = self.reference["benchmarkProfile"]
        height, width, _ = profile["observations"]["front_rgb"]["shape"]
        env = gym.make(self.task, num_envs=1, obs_mode="rgb", reward_mode="sparse",
                       control_mode=profile["action"]["controller"], sim_backend="cpu",
                       sensor_configs={"width": width, "height": height}, disable_env_checker=True)
        try:
            native = env.unwrapped
            robot = native.robot_uids
            if isinstance(robot, tuple):
                robot = list(robot)
            if (robot != self.config["robot"] or REGISTERED_ENVS[self.task].max_episode_steps != self.horizon
                    or native.control_freq != self.config["controlHz"]):
                raise ValueError("ManiSkill robot or control limits differ from the frozen tabletop recipe")
            if isinstance(native.single_action_space, gym.spaces.Dict):
                env = FlattenActionSpaceWrapper(env)
            space = env.action_space
            if space.shape != (self.action_size,) or not (np.all(space.low == -1) and np.all(space.high == 1)):
                raise ValueError("ManiSkill action shape or bounds differ from the frozen tabletop recipe")
            return env
        except Exception:
            env.close()
            raise

    def observation(self, raw):
        fields = self.reference["benchmarkProfile"]["observations"]
        observation = {name: raw["sensor_data"][field["camera"]]["rgb"][0].cpu().numpy()
                       for name, field in fields.items() if field["semantic"] == "rgb"}
        observation["instruction"] = self.config["instructions"][self.task]
        source = self.config.get("goalPosition")
        if source == "extra.goal_pos":
            goal = raw["extra"]["goal_pos"]
        elif source == "goal_site":
            # TwoRobotPickCube hides its goal marker and omits the target from RGB extras.
            goal = self.env.unwrapped.goal_site.pose.p
        elif source is None:
            return observation
        else:
            raise ValueError("unknown ManiSkill tabletop goal position source")
        observation["goal_pos"] = goal[0].cpu().numpy().copy()
        return observation

    @staticmethod
    def state(observation):
        return {"goal_pos": observation["goal_pos"].tolist()} if "goal_pos" in observation else {}
