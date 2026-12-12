"""BEHAVIOR-1K's original single-environment evaluator and saved-evidence checks."""

import hashlib
import json
import math
import os
import signal
from pathlib import Path
import time

from .binding import check_sample, digest, reference_horizon, validate_observation

SOURCE = {"repository": "https://github.com/StanfordVL/BEHAVIOR-1K",
          "commit": "bd049de3119acdcdf2334fe9e1ebe060fa20c108"}
DATA_ROOT = "/behavior-data"
ASSET_DIRS = ("behavior-1k-assets", "omnigibson-robot-assets", "2026-challenge-task-instances")
CAMERAS = {"head": "zed_link", "left_wrist": "left_realsense_link", "right_wrist": "right_realsense_link"}


def asset_digest(root):
    """The licensed encryption key stays outside the fingerprint and all evidence."""
    value = hashlib.sha256()
    root = Path(root)
    for folder in ASSET_DIRS:
        directory = root / folder
        if not directory.is_dir():
            raise ValueError("Missing prepared BEHAVIOR dataset: " + folder)
        for path in sorted(directory.rglob("*")):
            if path.is_symlink():
                raise ValueError("BEHAVIOR assets must not contain symbolic links")
            if path.is_file():
                value.update(path.relative_to(root).as_posix().encode() + b"\0")
                with path.open("rb") as stream:
                    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                        value.update(chunk)
                value.update(b"\0")
    return "sha256:" + value.hexdigest()


def check_runtime_assets(assets):
    if asset_digest(assets["target"]) != assets["digest"]:
        raise ValueError("BEHAVIOR assets differ from the frozen registration")
    if not (Path(assets["target"]) / "omnigibson.key").is_file():
        raise ValueError("Use the officially installed licensed dataset key")


def profile():
    observations = {
        f"robot_r1::{link}:Camera:0::rgb":
            {"semantic": "rgba", "camera": role, "layout": "HWC",
             "dtype": "uint8", "shape": [224, 224, 4]}
        for role, link in CAMERAS.items()
    }
    proprio = (("base_qvel", 3), ("arm_left_qpos", 7), ("arm_left_qvel", 7),
               ("eef_left_pos", 3), ("eef_left_quat", 4), ("gripper_left_qpos", 2),
               ("gripper_left_qvel", 2), ("arm_right_qpos", 7), ("arm_right_qvel", 7),
               ("eef_right_pos", 3), ("eef_right_quat", 4), ("gripper_right_qpos", 2),
               ("gripper_right_qvel", 2), ("trunk_qpos", 4), ("trunk_qvel", 4))
    observations.update({
        "robot_r1::proprio": {"semantic": "r1pro-native-proprioception", "dtype": "float32", "shape": [61],
            "order": [name + "[" + str(i) + "]" for name, size in proprio for i in range(size)]},
        "robot_r1::cam_rel_poses": {"semantic": "camera-extrinsics", "dtype": "float32", "shape": [21],
                                  "frame": "robot-base", "unit": "metres-and-xyzw",
            "order": [camera + "." + component for camera in ("left_wrist", "right_wrist", "head")
                      for component in ("x", "y", "z", "qx", "qy", "qz", "qw")]},
        "task_id": {"semantic": "behavior-2026-task-index", "dtype": "int64", "shape": [1]},
    })
    order = ["base_x", "base_y", "base_yaw", *["trunk_" + str(i) for i in range(4)],
             *["left_arm_" + str(i) for i in range(7)], "left_gripper",
             *["right_arm_" + str(i) for i in range(7)], "right_gripper"]
    return {"id": "behavior1k-r1pro-native/1", "observations": observations,
            "action": {"semantic": "r1pro-native-joint-targets", "shape": [23], "order": order,
                       "controller": "native-r1pro-joint-position-and-holonomic-base",
                       "frame": "robot-base",
                       "unit": "arms/trunk radians; base native normalized inputs; grippers native normalized inputs",
                       "rotation": "native-joint-angles", "gripper": "native-smooth-controller; no conversion"}}


def native_instance(reference, sample):
    env = reference["environment"]
    index = int(sample["initialStateId"])
    if (sample["environmentSeed"] != 0 or sample["taskId"] not in env["tasks"]
            or sample["taskId"] in env.get("unsupported", {}) or not 0 <= index < 20):
        raise ValueError("BEHAVIOR requires a frozen public-test ordinal 0..19 and native seed 0")
    return 301 + index


def policy_observations(obs, schema):
    # OmniGibson qualifies camera names with the robot prim name inside the flattened sensor key.
    native_names = {f"robot_r1::{link}:Camera:0::rgb": f"robot_r1::robot_r1:{link}:Camera:0::rgb"
                    for link in CAMERAS.values()}
    fields = {key: native_names[key] if native_names.get(key) in obs else key for key in schema}
    values = {key: obs[source].detach().cpu().numpy()[0]
              for key, source in fields.items() if source in obs}
    validate_observation(values, schema)
    return values


def native_float32_action(raw):
    import numpy as np

    if raw.shape != (1, 23) or raw.dtype.kind not in "fiu":
        raise ValueError("Policy must return one numeric native 23D action")
    with np.errstate(over="ignore", invalid="ignore"):
        action = raw.astype(np.float32)
    if not np.isfinite(action).all():
        raise ValueError("Policy action must be finite in native float32")
    return action


def evidence_report(report):
    normalized = report.get("normalized_agent_distance")
    if not isinstance(normalized, dict):
        return report
    distance = report.get("agent_distance", {})
    # Upstream uses infinity for a ratio whose denominator is zero.
    return {**report, "normalized_agent_distance": {
        part: None if value == math.inf and distance.get(part) == 0 else value
        for part, value in normalized.items()
    }}


def verify_behavior(reference, sample, controls, result, directory):
    import numpy as np
    directory = Path(directory)
    native = result["native"]
    instance = native_instance(reference, sample)
    report = native["report"]
    if json.loads((directory / "behavior-report.json").read_text()) != report:
        raise ValueError("Saved native report differs from the verdict")
    if (report["task"] != sample["taskId"] or report["instance_id"] != instance
            or report["rollout_id"] != 0 or report["steps"] != len(controls)
            or report.get("failure_reason") or type(report["success"]) is not bool
            or report["success"] != result["success"]):
        raise ValueError("BEHAVIOR native result differs from the frozen instance or execution")
    q = report["q_score"]["final"]
    if type(q) not in (int, float) or not math.isfinite(q) or not 0 <= q <= 1:
        raise ValueError("BEHAVIOR Q-score must be a finite fraction")
    if report["success"] and q != 1:
        raise ValueError("A successful BEHAVIOR episode must have Q-score 1")
    if native["score"] != q or native["instanceId"] != instance:
        raise ValueError("BEHAVIOR score or reset identity changed")
    challenge = reference.get("id") == "behavior1k-2026-r1pro-public/2"
    charged = 0.0
    for i, row in enumerate(controls):
        raw = np.load(directory / ("chunks/" + str(row["chunk"]) + ".raw.npy"), allow_pickle=False)
        action = np.load(directory / ("chunks/" + str(row["chunk"]) + ".npy"), allow_pickle=False)
        if not np.array_equal(native_float32_action(raw), action):
            raise ValueError("BEHAVIOR action differs from the native float32 cast")
        state = row["state"]
        if challenge:
            horizon = reference_horizon(reference, sample["taskId"])
            query, simulator = row["querySeconds"], row["simulatorSeconds"]
            if any(type(t) not in (float, int) or not math.isfinite(t) or t < 0 for t in (query, simulator)):
                raise ValueError("Invalid BEHAVIOR policy or simulator time")
            charged += query + simulator
            if query > 600 or charged > horizon:
                raise ValueError("BEHAVIOR exceeded its query or rollout deadline")
            if (state["episodeLength"] != i or state["truncated"] is not (i >= horizon)
                    or row["terminated"] is not (i == len(controls) - 1)):
                raise ValueError("BEHAVIOR native timeout differs from the recorded step")
        if (state["instanceId"] != instance or state["nativeStep"] != i + 1
                or state["success"] is not row["nativeSuccess"]
                or row["nativeDone"] is not row["terminated"]
                or row["nativeAction"] != row["action"]):
            raise ValueError("BEHAVIOR actions or native stopping evidence changed")
    if not controls or not controls[-1]["terminated"]:
        raise ValueError("BEHAVIOR valid episodes need native termination")


def bounded_query(callback, seconds, timeout_error):
    """Bound the complete synchronous query, including connect, send and metadata."""
    if seconds <= 0:
        raise timeout_error("Native query budget expired")
    previous = signal.getsignal(signal.SIGALRM)
    if signal.getitimer(signal.ITIMER_REAL)[0]:
        raise RuntimeError("An existing process alarm prevents a native query watchdog")
    def expired(*_):
        raise timeout_error("Native query budget expired; request was not retried")
    signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        return callback()
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def run_native_episode(request, destination, policy, *, prepare=None, cancelled=None):
    """Run the challenge evaluator with single-slot policy and simulator time accounting."""
    import numpy as np
    from .driver import EpisodeFailure
    from .evidence import seal, write_json

    reference, sample, binding = request["reference"], request["sample"], request["binding"]
    check_sample(sample, sample["sampleId"])
    instance = native_instance(reference, sample)
    directory = Path(destination)
    directory.mkdir(parents=True, exist_ok=False)
    start = time.monotonic()
    identity = {"referenceDigest": request["referenceDigest"], "policy": request["policy"],
                "execution": {"runId": os.environ["ORBIT_RUN_ID"], "trialId": request["trialId"]},
                "implementationDigest": request["implementationDigest"], "implementationArchive": True}
    horizon = reference_horizon(reference, sample["taskId"], sample=sample)
    contract = {"version": 2, "sampleRef": sample["sampleId"], "episodeId": request["episodeId"],
                "sample": sample, "sampleDigest": digest(sample), "bindingDigest": binding["digest"],
                "horizon": horizon, "replanSteps": 1, "identity": identity}
    write_json(directory / "contract.json", contract)
    write_json(directory / "resolved-binding.json", binding)
    result = {"version": 1, "sampleRef": sample["sampleId"], "episodeId": request["episodeId"],
              "success": False, "valid": False, "steps": 0, "issues": []}
    controls, pending = [], {}
    trace = (directory / "actions.jsonl").open("w")
    try:
        if prepare is not None:
            prepare()
        else:
            check_runtime_assets(reference["environment"]["assets"])
        from omegaconf import OmegaConf
        import torch as th
        import omnigibson as og
        from omnigibson.macros import gm
        from omnigibson.eval.evaluator import BatchedEvaluator, resolve_instance_ids
        from omnigibson.eval.policies import WebsocketPolicy
        from omnigibson.eval.utils.eval_utils import EVAL_TIMEOUT_MULTIPLIER, seed_everything
        gm.HEADLESS = True
        gm.RENDER_VIEWER_CAMERA = False
        seed_everything(0)
        if resolve_instance_ids(sample["taskId"], [int(sample["initialStateId"])], "public_test") != [instance]:
            raise ValueError("Native BEHAVIOR public split changed")

        class Transport:
            charged = 0.0

            def reset(self):
                policy.definition = {**policy.definition, "callTimeoutSec": min(policy.definition["callTimeoutSec"], 600)}
                try:
                    bounded_query(lambda: policy.reset(sample), policy.definition["callTimeoutSec"], TimeoutError)
                except TimeoutError as exc:
                    raise EpisodeFailure("call_watchdog", str(exc)) from exc
                except Exception as exc:
                    raise EpisodeFailure(getattr(exc, "kind", "policy_start"), str(exc)) from exc

            def act(self, obs):
                if cancelled and cancelled():
                    raise EpisodeFailure("infra", "Orbit cancelled the evaluation")
                policy.client.timeout = min(policy.definition["callTimeoutSec"], horizon - self.charged)
                inputs = policy_observations(obs, reference["benchmarkProfile"]["observations"])
                mapped = {target: inputs[source] for target, source in binding["observationMap"].items()}
                called = time.monotonic()
                try:
                    raw = np.asarray(bounded_query(lambda: policy.act(mapped), policy.client.timeout, TimeoutError))
                    elapsed = time.monotonic() - called
                    if elapsed > policy.client.timeout:
                        raise TimeoutError("BEHAVIOR policy query deadline expired")
                    self.charged += elapsed
                    action = native_float32_action(raw)
                except TimeoutError as exc:
                    raise EpisodeFailure("call_watchdog", str(exc)) from exc
                except ConnectionError as exc:
                    raise EpisodeFailure("server_unreachable", str(exc)) from exc
                except EpisodeFailure:
                    raise
                except Exception as exc:
                    raise EpisodeFailure("policy_act", str(exc)) from exc
                chunk = len(controls)
                folder = directory / "chunks"
                folder.mkdir(exist_ok=True)
                np.save(folder / (str(chunk) + ".npy"), action, allow_pickle=False)
                np.save(folder / (str(chunk) + ".raw.npy"), raw, allow_pickle=False)
                write_json(folder / (str(chunk) + ".json"),
                           {"sourceObservation": chunk, "inferSeconds": elapsed,
                            "nativeCast": "float32"})
                pending.update(chunk=chunk, action=action[0].tolist(), elapsed=elapsed)
                return th.from_numpy(action)

            def close(self):
                policy.close()

        transport = Transport()

        class NativePolicy(WebsocketPolicy):
            def __init__(self):
                super().__init__()
                self.policy = transport

            def close(self):
                self.policy.close()

        class Evaluator(BatchedEvaluator):
            def load_policy(self):
                return NativePolicy()

            def _apply_actions(self, actions, active_env_indices):
                state = self.instance_eval_states[0]
                if not controls:
                    write_json(directory / "initial-state.json",
                               {"sampleRef": sample["sampleId"], "initialStateId": sample["initialStateId"],
                                "initialStateDigest": sample["initialStateDigest"],
                                "state": {"instanceId": instance, "nativeStep": 0}})
                called = time.monotonic()
                terminated, truncated, info = super()._apply_actions(actions, active_env_indices)
                elapsed = time.monotonic() - called
                transport.charged += elapsed
                stopped = bool(terminated[0] or truncated[0])
                success = bool(state.env_accessor.success)
                native_action = actions[0].detach().cpu().numpy().tolist()
                if native_action != pending["action"]:
                    raise ValueError("Native robot action differs from the recorded policy action")
                row = {"phase": "control", "step": len(controls), "sourceObservation": len(controls),
                       "chunk": pending["chunk"], "chunkIndex": 0, "action": native_action,
                       "nativeAction": native_action, "reward": float(success), "nativeSuccess": success,
                       "terminated": stopped, "nativeDone": stopped, "wallSeconds": time.monotonic() - start,
                       "querySeconds": pending["elapsed"], "simulatorSeconds": elapsed,
                       "simulationSeconds": (len(controls) + 1) * float(og.sim.get_rendering_dt()),
                       "state": {"instanceId": instance, "nativeStep": len(controls) + 1, "success": success,
                                 "episodeLength": int(info[0]["episode_length"]), "truncated": bool(truncated[0])}}
                trace.write(json.dumps(row, allow_nan=False) + "\n")
                trace.flush()
                controls.append(row)
                result["steps"] = len(controls)
                if transport.charged > horizon:
                    raise EpisodeFailure("call_watchdog", "BEHAVIOR rollout time budget expired")
                if len(controls) > horizon and not bool(truncated[0]):
                    raise ValueError("Missing BEHAVIOR native timeout")
                return terminated, truncated, info

        cfg = OmegaConf.create({"task": {"name": sample["taskId"]}, "headless": True,
            "num_envs": 1, "mode": "public_test", "seed": 0, "partial_scene_load": True,
            "max_steps": None, "write_video": True, "robot": None, "policy_name": "orbit-policy",
            "env_wrapper": {"_target_": "omnigibson.eval.wrappers.DefaultWrapper"}})
        with Evaluator(cfg) as evaluator:
            if int(evaluator.human_stats["length"] * EVAL_TIMEOUT_MULTIPLIER) != horizon:
                raise ValueError("Native human-demo budget differs from the frozen reference")
            rows = evaluator.run([instance], write_video=True, video_path=str(directory),
                                 metrics_dir=str(directory), rollout_id=0)
            video = directory / f"{sample['taskId']}_{instance}_0.mp4"
            if video.is_file():
                video.rename(directory / "video.mp4")
            else:
                result["issues"].append("BEHAVIOR submission video is missing")
            report = evidence_report(rows[instance])
            write_json(directory / "behavior-report.json", report)
            result["native"] = {"report": report, "score": report.get("q_score", {}).get("final", 0),
                                "instanceId": instance}
            if report.get("failure_reason"):
                result.update(failure="policy_act", issues=[report["failure_reason"]])
            else:
                result.update(valid=True, success=bool(report["success"]))
    except Exception as exc:
        result.update(valid=False, failure=getattr(exc, "kind", "env_step"), issues=[str(exc)])
    finally:
        trace.close()
        try:
            policy.close()
        except Exception as exc:
            result.update(valid=False, failure="infra")
            result["issues"].append("policy cleanup: " + str(exc))
        result["wallSeconds"] = time.monotonic() - start
        seal(directory, result)
    return result
