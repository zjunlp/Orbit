"""Explicit, deterministic mappings between endpoint semantic descriptions."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

GENERATED_ENVIRONMENTS = ("registered-gym", "robocasa365", "robotwin", "maniskill3", "maniskill3-tabletop",
                          "metaworld", "calvin", "robolab", "robodojo", "vlabench", "robocasa-v02", "rlbench", "robomimic",
                          "vima-bench", "molmospaces", "colosseum-v2", "vla-arena", "libero-pro", "libero-mem", "bigym2", "cliport",
                          "eb-navigation", "chores", "hssd-ov", "behavior1k", "robomme")


def digest(value):
    content = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False, ensure_ascii=False)
    return "sha256:" + hashlib.sha256(content.encode("utf-8")).hexdigest()


def file_digest(path):
    result = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(chunk)
    return "sha256:" + result.hexdigest()


def check_sample(sample, sample_ref):
    if sample.get("sampleId") != sample_ref or digest({k: v for k, v in sample.items() if k != "sampleId"}) != sample_ref:
        raise ValueError("sampleId differs from the sample content or frozen sampleRef")


def seed_asset(reference, task):
    environment = reference["environment"]
    assets = environment.get("assets")
    if assets and not assets.get("digest"):
        raise ValueError("use the generated reference with the frozen environment asset digest")
    reset = ("layouts[task][environmentSeed][initialStateId]" if reference["environment"].get("kind") == "robodojo"
             else "environmentSeed,sceneGrid[initialStateId]" if "simplerScenes" in reference["environment"]
             else "environmentSeed+initialStateId")
    if environment.get("protocol") == "xiaomi-robotics-1":
        reset = "environmentSeed+50*taskSetIndex+initialStateId"
    elif environment.get("protocol") == "gigaworld-policy-01":
        reset = "constructorSeed=environmentSeed,resetSeed=null if initialStateId=0 else environmentSeed+initialStateId"
    if "vlabenchEpisodeCounts" in reference["environment"]:
        reset = "officialTrack[taskId][initialStateId]"
        if environment.get("sceneMode") != "upstream":
            reset += ",environmentSeed+initialStateId"
    if reference["environment"].get("protocol") == "rvt-test":
        reset = "testDemo[taskId][initialStateId]"
    if "initialStateCounts" in environment:
        if environment.get("protocol") not in ("xiaomi-robotics-1", "gigaworld-policy-01"):
            reset = "fixedInitialState[taskId][initialStateId],environmentSeed"
        if "initialStateDigests" in environment and task not in environment.get("unsupported", {}):
            return environment["initialStateDigests"][task]
    return digest({"reset": reset, "task": task, "profile": digest(reference)})


def cliport_episode(environment, sample):
    if "testEpisodes" not in environment:
        raise ValueError("regenerate the CLIPort seed catalogue and registration with per-sample horizons")
    return environment["testEpisodes"][sample["taskId"]][int(sample["initialStateId"])]


def reference_horizon(reference, task, *, sample=None):
    environment = reference.get("environment", {})
    if environment.get("kind") == "libero-mem" and environment.get("protocol") == "mem-evaluation":
        return environment["catalog"][task]["episodes"][int(sample["initialStateId"])]["horizon"]
    if environment.get("kind") == "cliport":
        return cliport_episode(environment, sample)["horizon"]
    if "horizons" in environment:
        return environment["horizons"][task]
    return environment.get("horizon", reference.get("horizons", {}).get(task.split(":")[0]))


def resolve_binding(benchmark, policy, observation_map):
    if set(observation_map) != set(policy["observations"]):
        raise ValueError("explicit mappings must cover exactly the policy observation fields")
    for target, source in observation_map.items():
        if source not in benchmark["observations"]:
            raise ValueError("missing benchmark observation: " + source)
        expected, actual = policy["observations"][target], benchmark["observations"][source]
        if not expected or expected != actual:
            raise ValueError("incompatible semantics for " + target + " <- " + source)
        if not {"semantic", "dtype", "shape"}.issubset(expected) or str(expected["semantic"]).lower() == "raw":
            raise ValueError("incomplete semantic declaration for " + target)
        if expected["semantic"] == "rgb" and (not expected.get("camera") or not expected.get("layout")):
            raise ValueError("missing camera identity or layout for " + target)
        if "position" in expected["semantic"] and not expected.get("unit"):
            raise ValueError("missing physical unit for " + target)
        if any(term in expected["semantic"] for term in ("position", "orientation")) and not expected.get("frame"):
            raise ValueError("missing coordinate frame for " + target)
    action = policy.get("action")
    if not action or action != benchmark.get("action"):
        raise ValueError("action semantics differ; an explicit verified conversion is required")
    if not {"semantic", "shape", "controller", "frame", "unit", "rotation", "gripper"}.issubset(action):
        raise ValueError("incomplete action semantic declaration")
    shape, order = action["shape"], action.get("order")
    if len(shape) == 1 and order is not None:
        if len(order) != shape[0]:
            raise ValueError("action order length must match the action dimension")
        if len(set(order)) != len(order):
            raise ValueError("action order must not contain duplicate names")
    result = {
        "version": 1,
        "benchmarkProfile": benchmark,
        "policyProfile": policy,
        "observationMap": dict(sorted(observation_map.items())),
    }
    return {**result, "digest": digest(result)}


def validate_observation(observation, descriptions):
    import numpy as np
    for name, description in descriptions.items():
        value = observation[name]
        if description["dtype"] == "string":
            if not isinstance(value, str):
                raise ValueError("expected text observation: " + name)
            continue
        array = np.asarray(value)
        if list(array.shape) != description["shape"] or str(array.dtype) != description["dtype"]:
            raise ValueError("observation shape or dtype mismatch: " + name)
        if array.dtype.kind in "fc" and not np.isfinite(array).all():
            raise ValueError("non-finite observation: " + name)


def robodojo_layout(reference, task, eval_seed, index):
    environment = reference["environment"]
    if task not in environment["tasks"] or task in environment.get("unsupported", {}):
        raise ValueError("RoboDojo task is unavailable in the frozen catalog")
    layouts = environment.get("layouts", {}).get(task, {}).get(str(eval_seed), [])
    if not 0 <= index < len(layouts):
        raise ValueError("RoboDojo layout index exceeds the frozen evaluation seed partition")
    layout = layouts[index]
    if layout["id"] != index:
        raise ValueError("RoboDojo layout ordinal differs from the frozen catalog")
    return layout


def robotwin_seed(environment_seed, initial_state):
    seed = environment_seed + initial_state
    if environment_seed < 0 or initial_state < 0 or seed >= 2 ** 32:
        raise ValueError("RoboTwin seed must fit in an unsigned 32-bit integer")
    return seed


def robocasa365_seed(seed):
    if not 0 <= seed < 2 ** 32:
        raise ValueError("RoboCasa365 scene seed must fit in an unsigned 32-bit integer")
    return seed


def fast_wam_seed(reference):
    if reference.get("environment", {}).get("protocol") == "fast-wam":
        return reference["parameters"]["environmentSeed"]
    return None


def numpy_seed(seed):
    if not 0 <= seed < 2 ** 32:
        raise ValueError("environment seed must fit in an unsigned 32-bit integer")
    return seed


def libero_seed(seed, reference=None):
    fixed = fast_wam_seed(reference or {})
    if fixed is not None and seed != fixed:
        raise ValueError(f"Fast-WAM requires the frozen LIBERO environment seed {fixed}")
    return numpy_seed(seed)


def reset_seed(sample, reference=None):
    """Use a separate scene index and RNG seed for a fixed scene grid."""
    environment = reference["environment"] if reference else {}
    if environment.get("kind") == "robotwin":
        return robotwin_seed(sample["environmentSeed"], int(sample["initialStateId"]))
    if environment.get("kind") == "robodojo":
        robodojo_layout(reference, sample["taskId"], sample["environmentSeed"], int(sample["initialStateId"]))
        return sample["environmentSeed"]
    if environment.get("kind") == "calvin":
        index = int(sample["initialStateId"])
        if sample["environmentSeed"] != 0 or not 0 <= index < len(environment["catalog"]["sequences"]):
            raise ValueError("CALVIN samples require environment seed 0 and a frozen sequence index")
        return index
    if "simplerScenes" in environment:
        return numpy_seed(sample["environmentSeed"])
    index = int(sample["initialStateId"])
    if environment.get("protocol") == "xiaomi-robotics-1":
        task_index = environment["taskIndexes"].get(sample["taskId"])
        if sample["environmentSeed"] != environment["environmentSeed"] or task_index is None or not 0 <= index < 50:
            raise ValueError("Xiaomi RoboCasa365 requires the frozen task set index, seed and trial")
        return robocasa365_seed(sample["environmentSeed"] + task_index * 50 + index)
    if "initialStateCounts" in environment:
        seed = sample["environmentSeed"]
        count = environment["initialStateCounts"].get(sample["taskId"], 0)
        if not 0 <= index < count or not 0 <= seed < 2 ** 32 or seed != environment.get("environmentSeed", seed):
            raise ValueError("sample is outside the frozen initial-state catalog or seed recipe")
        if environment.get("protocol") == "gigaworld-policy-01":
            return robocasa365_seed(seed + index)
        if environment.get("kind") == "bigym2":
            return seed + index
        if environment.get("kind") == "cliport":
            return cliport_episode(environment, sample)["seed"]
        if environment.get("kind") == "robomme":
            return environment["testEpisodes"][sample["taskId"]][index]["seed"]
        if environment.get("kind") == "vla-arena" and environment.get("protocol") == "dm05":
            seed += environment["catalog"][sample["taskId"]]["index"] * 10000 + sample["repetition"]
            if not 0 <= seed < 2 ** 32:
                raise ValueError("DM0.5 Arena episode seed must fit in an unsigned 32-bit integer")
        return seed
    seed = sample["environmentSeed"] + index
    if ("simplerRobot" in environment
            or environment.get("kind") in ("maniskill3", "maniskill3-tabletop")
            or environment.get("registration") == "gr00t.eval.sim.SimplerEnv.simpler_env"):
        return numpy_seed(seed)
    if environment.get("kind") == "robocasa365":
        return robocasa365_seed(seed)
    if environment.get("kind") in ("robocasa-v02", "rlbench", "robomimic", "vima-bench", "colosseum-v2"):
        count = environment.get("initialStateCount")
        if (sample["environmentSeed"] < 0 or index < 0 or not 0 <= seed < 2 ** 32
                or (count is not None and index >= count)
                or (environment.get("protocol") == "rvt-test" and sample["environmentSeed"] != 0)):
            raise ValueError("sample is outside the frozen native initial states or unsigned seed range")
    if environment.get("kind") == "vlabench":
        count = environment.get("vlabenchEpisodeCounts", {}).get(sample["taskId"])
        if not 0 <= seed < 2 ** 32 or (count is not None and
                                      (sample["environmentSeed"] != 42 or not 0 <= index < count)):
            raise ValueError("VLABench sample is outside the frozen track or unsigned seed range")
    if environment.get("kind") in ("metaworld", "robolab", "robodojo") and not 0 <= seed < 2 ** 32:
        raise ValueError("native scene seed must fit in an unsigned 32-bit integer")
    return seed


def check_distinct_resets(samples, reference=None):
    """Different sampleIds must not alias one native reset (e.g. seeds 7+1 and 8+0)."""
    seen = {}
    for sample in samples:
        scene = int(sample["initialStateId"]) if reference and ("simplerScenes" in reference["environment"]
                     or "initialStateCounts" in reference["environment"]
                     or reference["environment"].get("kind") == "robodojo") else None
        key = (sample["taskId"], scene, reset_seed(sample, reference), sample["policySeed"], sample["repetition"])
        if seen.setdefault(key, sample["sampleId"]) != sample["sampleId"]:
            raise ValueError("two planned samples resolve to the same native reset seed")


def check_plan_resets(samples, reference):
    environment = reference.get("environment", {})
    if environment.get("kind") == "libero-plus" and environment.get("protocol") == "one-trial":
        if (len({item["taskId"] for item in samples}) != len(samples)
                or any(item["initialStateId"] != "0" or item["repetition"] != 0 for item in samples)):
            raise ValueError("LIBERO-Plus evaluates each variant once at initial state 0")
    if environment.get("kind") in GENERATED_ENVIRONMENTS:
        check_distinct_resets(samples, reference)
    else:
        for sample in samples:
            libero_seed(sample["environmentSeed"], reference)
