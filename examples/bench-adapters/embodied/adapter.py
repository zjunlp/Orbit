#!/usr/bin/env -S python3 -B
"""Orbit protocol 1 adapter: native environments, independent policy, one planned episode."""

import ast
from itertools import islice, takewhile
import json
import math
from pathlib import Path
from pickletools import genops
import shutil
import subprocess
import sys
import uuid
from zipfile import BadZipFile, ZipFile

HERE = Path(__file__).resolve().parent
SDK = HERE.parents[1] / "sdk"
sys.path.insert(0, str(SDK))
from orbit_bench import invalid, main, pinned, valid
from orbit_embodied import digest, resolve_binding
from orbit_embodied.binding import (
    GENERATED_ENVIRONMENTS, check_distinct_resets, check_plan_resets, check_sample, fast_wam_seed,
    file_digest, libero_seed, reset_seed, seed_asset,
)
from orbit_embodied.libero_plus import PERTURBATIONS, catalog as libero_plus_catalog, metric_name
from orbit_embodied.simpler import initial_state_count, scene_at
from orbit_embodied.vlabench import METRICS as VLABENCH_METRICS, initial_state_count as vlabench_state_count


CALVIN_COMPLETED_SUBTASKS = "completed_subtasks"
MEM_SUBGOAL_RATE = "subgoal_completion_rate"
LIBERO_TASK_MAP = "libero/libero/benchmark/libero_suite_task_map.py"


def reports_arena_safety_cost(environment):
    return environment.get("kind") == "vla-arena" and environment.get("suite", "").startswith("safety_")


def report_scope(reference):
    """Freeze task groups and quotas with the benchmark, independent of the selected plan."""
    scope = {key: reference[config] for config, key in (
        ("scoreGroups", "groups"), ("scoreGroupMetric", "groupMetric"),
        ("scoreGroupOnly", "groupOnly"), ("scoreCoverage", "coverage")) if config in reference}
    environment = reference.get("environment", {})
    if environment.get("kind") == "robodojo" and "dimensions" in environment:
        dimensions = environment["dimensions"]
        groups = {task: group for group, tasks in dimensions.items() for task in tasks}
        pairs = {task: task + "_random" for task in dimensions["Generalization"]}
        if (len(groups) != 42 or len(dimensions) != 5 or len(pairs) != 12
                or set(environment["tasks"]) != set(groups) | set(pairs.values())):
            raise ValueError("RoboDojo score groups must cover the official task inventory")
        scope.update(groups=groups, groupMetric="success_rate",
                     strata={"seeds": [0, 1, 2], "perTask": 50, "pairs": pairs})
    return scope


def check_source(root, source, files):
    commit = subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()
    if commit != source["commit"]:
        raise ValueError("unexpected source revision for " + source["repository"])
    for name, expected in files.items():
        if file_digest(root / name) != expected:
            raise ValueError("reference source changed: " + name)


def implementation_digest():
    files = {"adapter.py": file_digest(HERE / "adapter.py"), "run.py": file_digest(HERE / "run.py")}
    for path in sorted((SDK / "orbit_embodied").glob("*.py")):
        if not path.name.startswith("test_"):
            files["sdk/" + path.name] = file_digest(path)
    return digest(files)


def reference_profile(config):
    reference = json.loads(config.get("reference") or (HERE / "reference.json").read_text())
    if config.get("profileDigest") != digest(reference):
        raise ValueError("register the exact reference profileDigest; floating profiles are not allowed")
    return reference


def settings(req):
    config = req["benchmark"]["config"]
    unknown = set(config) - {"image", "profileDigest", "reference", "implementationDigest", "suite", "python", "simGpus", "simGpuMemGB", "renderer"}
    if unknown:
        raise ValueError("unknown embodied settings: " + ", ".join(sorted(unknown)))
    reference = reference_profile(config)
    if config.get("implementationDigest") != implementation_digest():
        raise ValueError("adapter/SDK content changed; explicitly register the new implementation")
    root = Path(req["benchmark"]["path"])
    for relative, expected in reference["reference"]["files"].items():
        if file_digest(root / relative) != expected:
            raise ValueError("reference input changed: " + relative)
    image = config.get("image", "")
    if not pinned(image):
        raise ValueError("the benchmark image must be an immutable image ID or repository digest")
    kind = reference.get("environment", {}).get("kind")
    renderers = {"rlbench": ("xvfb-glx",), "vima-bench": ("pybullet-direct",),
                 "cliport": ("pybullet-direct",), "bigym2": ("egl",),
                 "eb-navigation": ("vulkan",), "chores": ("vulkan",), "hssd-ov": ("egl",)}.get(kind, ("osmesa", "egl", "vulkan"))
    if config.get("renderer", "osmesa") not in renderers:
        raise ValueError("unsupported native renderer")
    return root, config, reference


def libero_initial_state_count(asset):
    """Read the shape header of the upstream Torch archive's NumPy matrix."""
    try:
        with ZipFile(asset) as archive:
            metadata, = (name for name in archive.namelist() if name.endswith("/data.pkl"))
            with archive.open(metadata) as stream:
                operations = ((op.name, arg) for op, arg, _ in genops(stream.read(256)))
                # Parse only the shape header. Loading the pickle would execute its instructions.
                constructor = [arg for op, arg in takewhile(lambda item: item[0] != "MARK", operations)
                               if op == "GLOBAL"]
                version, count, width, shape = islice(operations, 4)
        if (len(constructor) >= 2 and constructor[0] in
                ("numpy.core.multiarray _reconstruct", "numpy._core.multiarray _reconstruct")
                and constructor[1] == "numpy ndarray" and version[1] == 1 and shape[0] == "TUPLE2"
                and all(type(value) is int and value > 0 for value in (count[1], width[1]))):
            return count[1]
    except (BadZipFile, ValueError) as exc:
        raise ValueError(f"invalid LIBERO initial-state metadata in {asset.name}") from exc
    raise ValueError(f"unsupported LIBERO initial-state matrix in {asset.name}")


def catalog(root, suite, *, standalone=False):
    checkout = root if standalone else root / "third_party/libero"
    task_map = checkout / LIBERO_TASK_MAP
    tree = ast.parse(task_map.read_text())
    assignment = next(node for node in tree.body if isinstance(node, ast.Assign)
                      and any(isinstance(t, ast.Name) and t.id == "libero_task_map" for t in node.targets))
    names = ast.literal_eval(assignment.value)[suite]
    result = []
    for index, name in enumerate(names):
        asset = task_map.parents[1] / "init_files" / suite / (name + ".pruned_init")
        count = libero_initial_state_count(asset)
        result.append({"id": suite + ":" + name, "title": name.replace("_", " "),
                       "supported": True, "reason": None,
                       "initialStates": {"count": count},
                       "tags": {"suite": suite, "taskIndex": str(index),
                                "initialStateDigest": file_digest(asset),
                                "initialStateCount": str(count)}})
    return result


def set_initial_state_count(task, count):
    task["initialStates"] = {"count": count}
    task["tags"]["initialStateCount"] = str(count)


def tasks(req):
    root, config, reference = settings(req)
    suite = config.get("suite", "libero_spatial")
    scope = report_scope(reference)
    environment = reference.get("environment", {})
    kind = environment.get("kind")
    calvin = kind == "calvin"
    robodojo = kind == "robodojo"
    if kind in GENERATED_ENVIRONMENTS:
        listing = [{"id": task, "title": task.split("/")[-1].replace("_", " "),
                    "supported": True, "reason": None, "tags": {"initialStateDigest": seed_asset(reference, task)}}
                   for task in environment["tasks"]]
        for task in listing:
            reason = environment.get("unsupported", {}).get(task["id"])
            if reason:
                task.update(supported=False, reason=reason)
            if "taskTitles" in environment:
                task["title"] = environment["taskTitles"].get(task["id"], task["title"])
            task["tags"] = {**environment.get("taskTags", {}).get(task["id"], {}), **task["tags"]}
            if kind == "robocasa365" and task["id"] in environment.get("customHorizons", {}):
                task["tags"]["horizonSource"] = "orbit-extended"
                task["tags"]["horizon"] = str(environment["customHorizons"][task["id"]])
            if "initialStateCounts" in environment:
                set_initial_state_count(task, environment["initialStateCounts"].get(task["id"], 0))
            if environment.get("kind") == "robodojo":
                counts = {seed: len(rows) for seed, rows in environment["layouts"].get(task["id"], {}).items()}
                task["initialStates"] = {"countsBySeed": counts}
        if "simplerScenes" in environment:
            for task in listing:
                set_initial_state_count(task, initial_state_count(environment, task["id"]))
        if calvin:
            set_initial_state_count(listing[0], len(environment["catalog"]["sequences"]))
        if kind == "vlabench":
            for task in listing:
                count = vlabench_state_count(environment, task["id"])
                if count is not None:
                    set_initial_state_count(task, count)
        if kind in ("robocasa-v02", "rlbench") and "initialStateCount" in environment:
            for task in listing:
                set_initial_state_count(task, environment["initialStateCount"])
    elif kind == "libero-plus":
        if suite != environment["suite"]:
            raise ValueError("LIBERO-Plus suite differs from the frozen registration")
        listing = libero_plus_catalog(root, suite)
        if environment.get("protocol") == "one-trial":
            groups = {task["id"]: task["tags"]["perturbation"] for task in listing}
            scope.update(groups=groups, coverage={"tasks": list(groups), "perTask": 1, "firstStates": True})
        for task in listing:
            set_initial_state_count(task, 1)
    else:
        if suite not in reference["horizons"]:
            raise ValueError("unsupported LIBERO suite")
        listing = catalog(root, suite, standalone=LIBERO_TASK_MAP in reference["reference"]["files"])
        if listing and reference["id"] in ("openpi-libero-reference/1", "openvla-oft-libero-reference/1"):
            scope.update(coverage={"tasks": [task["id"] for task in listing], "perTask": 50, "firstStates": True})
        fixed_seed = fast_wam_seed(reference)
        if fixed_seed is not None:
            for task in listing:
                task["initialStates"] = {"countsBySeed": {str(fixed_seed): task["initialStates"]["count"]}}
    source = reference["reference"].get("evaluation", reference["reference"].get("openpi"))
    metrics = []
    if calvin:
        metrics = [{"name": CALVIN_COMPLETED_SUBTASKS, "label": "Completed subtasks", "range": [0, 5],
                    "primary": True}]
        metrics.extend({"name": f"success_at_{n}", "label": f"Completed at least {n}", "unit": "ratio",
                        "range": [0, 1]} for n in range(1, 6))
    if robodojo:
        metrics = [{"name": "success_rate", "label": "Native success", "unit": "ratio", "range": [0, 1]},
                   {"name": "process_score", "label": "Native process score", "range": [0, 100]}]
    if kind == "robolab":
        metrics = [{"name": "progress_score", "label": "Native progress score", "unit": "ratio", "range": [0, 1]},
                   {"name": "failure_progress", "label": "Progress on failures", "unit": "ratio", "range": [0, 1]}]
    if kind == "vlabench":
        metrics = [{"name": name, "label": label, "unit": "ratio", "range": [0, 1]}
                   for name, label in VLABENCH_METRICS.items()]
    elif kind == "vima-bench" and "maxResetAttempts" in environment:
        metrics = [{"name": "reset_attempts", "label": "Scene reset attempts", "higherIsBetter": False}]
    elif kind == "libero-plus":
        metrics = [{"name": metric_name(category), "label": category + " success", "unit": "ratio",
                    "range": [0, 1]} for category in PERTURBATIONS]
    elif kind == "vla-arena":
        levels = sorted({row["level"] for row in environment["catalog"].values()})
        metrics = [{"name": f"success_l{level}", "label": f"L{level} success",
                    "unit": "ratio", "range": [0, 1]} for level in levels]
        if reports_arena_safety_cost(environment):
            metrics.append({"name": "safety_cost", "label": "Native safety cost",
                            "unit": "cost", "higherIsBetter": False})
            metrics.extend({"name": f"safety_cost_l{level}", "label": f"L{level} safety cost",
                            "unit": "cost", "higherIsBetter": False} for level in levels)
    elif kind == "libero-mem":
        metrics = [{"name": MEM_SUBGOAL_RATE, "label": "Subgoal completion rate", "unit": "ratio",
                    "range": [0, 1], "primary": True},
                   {"name": "success_rate", "label": "Full sequence success", "unit": "ratio", "range": [0, 1]}]
    elif kind == "behavior1k":
        metrics = [{"name": "success_rate", "label": "Native success", "unit": "ratio", "range": [0, 1]}]
    elif kind == "cliport":
        metrics = [{"name": "success_rate", "label": "Reward above 0.99", "unit": "ratio", "range": [0, 1]}]
    elif kind == "bigym2":
        metrics = [{"name": "fall_rate", "label": "Fell during episode", "unit": "ratio",
                    "higherIsBetter": False, "range": [0, 1]}]
    elif kind == "robomme":
        from orbit_embodied.robomme import SUITES
        metrics = [{"name": suite + "_success", "label": suite.title() + " success",
                    "unit": "ratio", "range": [0, 1]} for suite in SUITES]
    elif kind == "colosseum-v2":
        metrics = [{"name": "success_at_end", "label": "Success at horizon", "unit": "ratio", "range": [0, 1]}]
    elif kind in ("maniskill3", "maniskill3-tabletop") and environment.get("protocol") == "full-horizon":
        metrics = [{"name": "success_once", "label": "Success once", "unit": "ratio", "range": [0, 1]},
                   {"name": "success_at_end", "label": "Success at horizon", "unit": "ratio", "range": [0, 1]}]
    elif kind == "metaworld" and environment.get("protocol") == "mt50":
        metrics = [{"name": "episode_return", "label": "Episode return"}]
    elif environment.get("simplerPaper") and environment["simplerRobot"] == "widowx":
        metrics = [{"name": "partial_success", "label": "Source object grasped", "unit": "ratio", "range": [0, 1]}]
    elif kind == "molmospaces" and reference["parameters"].get("reportAnySuccess"):
        metrics = [{"name": "success_at_end", "label": "Final-frame success", "unit": "ratio", "range": [0, 1]},
                   {"name": "success_any", "label": "Any recorded frame succeeded", "unit": "ratio", "range": [0, 1]}]
    elif kind == "eb-navigation":
        from orbit_embodied.eb_navigation import SPLITS
        metrics = [{"name": "distance_to_target", "label": "Final distance to target", "unit": "m",
                    "higherIsBetter": False}, {"name": "steps", "label": "Control steps", "higherIsBetter": False}]
        metrics.extend({"name": split + "_success", "label": split.replace("_", " ") + " success",
                        "unit": "ratio", "range": [0, 1]} for split in SPLITS)
    elif kind in ("chores", "hssd-ov"):
        metrics = [{"name": "steps", "label": "Control steps", "higherIsBetter": False}]
        if kind == "chores":
            metrics.append({"name": "sel", "label": "Success weighted by episode length", "unit": "ratio", "range": [0, 1]})
        else:
            metrics.extend([{"name": "distance_to_target", "label": "Final geodesic distance", "unit": "m",
                             "higherIsBetter": False},
                            {"name": "spl", "label": "Success weighted by path length", "unit": "ratio", "range": [0, 1]}])
    variant = {"chores-small/1": "CHORES-S", "chores-large/1": "CHORES-L"}.get(reference["id"]) if kind == "chores" else None
    resources = simulator_resources(config, kind)
    return {"tasks": listing,
            **({"metrics": metrics} if metrics else {}),
            "validateSamplePlan": True,
            "capabilities": {"embodied": {
                                 "profile": reference["id"], "semanticProfile": reference["benchmarkProfile"],
                                 "observationMap": reference["observationMap"],
                                 "replanSteps": reference["parameters"]["replanSteps"],
                                 **({"batch": {"maxEpisodes": 128}} if kind not in ("rlbench", "behavior1k") else {}),
                             }, "methods": ["policy"],
                             **({"identity": {"id": "chores", "name": "CHORES", "variant": variant}}
                                if variant else {}),
                             **({"identity": {"id": "eb-navigation", "name": "EB-Navigation",
                                              "variant": ("First person" if environment.get("view") == "first-person"
                                                          else "SeeNav annotated dual view")}}
                                if kind == "eb-navigation" else {}),
                             **({"identity": {"id": "robomme", "name": "RoboMME",
                                              "variant": "OOD test" if environment.get("suite") == "ood_test" else "Public test"}}
                                if kind == "robomme" else {}),
                             "taxonomy": {"domains": ["robotics"],
                                          "taskTypes": (["navigation", "manipulation"] if kind == "chores" else
                                                        ["navigation"] if kind in ("eb-navigation", "hssd-ov") else ["manipulation"]),
                                          "interfaces": ["physical-control"], "platforms": ["simulation"],
                                          "world": ["controlled"], "feedback": ["step"], "participants": [],
                                          "scoringEvidence": ["trajectory"], "scoringMethods": ["rule-check"]},
                             "scoreKind": "scalar" if calvin or robodojo or kind in ("libero-mem", "cliport", "behavior1k") else "binary", "rescore": "evidence",
                             # A still policy can satisfy a goal that holds at the start.
                             "calibration": {"empty": "any", "oracle": "none", "seedsVary": True},
                             "conditions": {"Protocol": reference["id"], "Profile digest": digest(reference),
                                            "Source": source["commit"],
                                            "Environment": config["image"], "Renderer": config.get("renderer", "osmesa"),
                                            "Default simulator CPU": f'{resources["cpus"]} cores',
                                            "Default simulator memory": f'{resources["memGB"]} GB',
                                            "Default simulator GPU count": str(resources["gpus"]),
                                            "Default simulator VRAM minimum": (config["simGpuMemGB"] + " GB"
                                                                               if "gpuMemGB" in resources else "No minimum"),
                                            **({"Allowed simulator GPU models": ", ".join(resources["gpuModels"])}
                                               if "gpuModels" in resources else {}),
                                            "Randomness": "fresh policy service per solve Run; fixed batches advance its declared stream in frozen order"}},
            "official": {"name": reference.get("scoreName", "OpenPI LIBERO success"), "version": source["commit"],
                         **scope,
                         "errors": reference.get("scoreErrors", "fail"), "unit": reference.get("scoreUnit", "sample"),
                         **({"metric": CALVIN_COMPLETED_SUBTASKS} if calvin else
                            {"metric": MEM_SUBGOAL_RATE} if kind == "libero-mem" else {})}}


def stage(req):
    destination = Path(req["trial"]["staging"])
    destination.mkdir(parents=True, exist_ok=True)
    source = SDK / "orbit_embodied"
    staged_sdk = destination / "python/orbit_embodied"
    shutil.copytree(source, staged_sdk, dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns("__pycache__", "test_*.py"))
    # Retries reuse the trial directory; a deleted module must not enter the new archive.
    for module in staged_sdk.glob("*.py"):
        if not (source / module.name).is_file():
            module.unlink(missing_ok=True)
    shutil.copy2(HERE / "run.py", destination / "run.py")
    shutil.copy2(HERE / "adapter.py", destination / "adapter.py")
    return destination


def solve_member(trial, reference, implementation, episode_id):
    if "seed" in trial or not trial.get("sample") or trial["sampleRef"] != trial["sample"]["sampleId"]:
        raise ValueError("native embodied execution requires a planned sample, not legacy seeds")
    check_sample(trial["sample"], trial["sampleRef"])
    environment = reference.get("environment", {})
    sample = trial["sample"]
    if environment.get("kind") not in GENERATED_ENVIRONMENTS:
        libero_seed(sample["environmentSeed"], reference)
    if environment.get("kind") in ("registered-gym", "maniskill3", "maniskill3-tabletop"):
        reset_seed(sample, reference)
    if "simplerScenes" in environment:
        scene_at(environment, sample["taskId"], int(sample["initialStateId"]))
    if environment.get("kind") in ("robocasa365", "robolab", "robodojo"):
        if sample["taskId"] not in environment["tasks"] or sample["taskId"] in environment.get("unsupported", {}):
            raise ValueError("task is unavailable in the frozen native catalog")
        if sample["initialStateDigest"] != seed_asset(reference, sample["taskId"]):
            raise ValueError("sample differs from the frozen native reset recipe")
        reset_seed(sample, reference)
    if environment.get("kind") in ("vlabench", "robocasa-v02", "rlbench", "robomimic", "vima-bench",
                                  "molmospaces", "colosseum-v2", "vla-arena", "libero-pro", "libero-mem", "bigym2", "cliport",
                                  "eb-navigation", "chores", "hssd-ov", "behavior1k", "robomme"):
        if (sample["taskId"] not in environment["tasks"] or sample["taskId"] in environment.get("unsupported", {})
                or sample["initialStateDigest"] != seed_asset(reference, sample["taskId"])):
            raise ValueError("sample differs from the frozen native catalog")
        reset_seed(sample, reference)
    if environment.get("kind") == "libero-plus":
        if (sample["taskId"].partition(":")[0] not in reference["horizons"] or sample["initialStateId"] != "0"
                or (environment.get("protocol") == "one-trial" and sample["repetition"] != 0)):
            raise ValueError("LIBERO-Plus requires the selected suite and one initial state per task")
    definition = trial["method"].get("policySnapshot")
    if not definition:
        raise ValueError("missing or incompatible frozen policy definition")
    binding = trial.get("binding")
    expected = resolve_binding(reference["benchmarkProfile"], definition["profile"], reference["observationMap"])
    if binding != expected:
        raise ValueError("resolved binding differs from the submitted snapshot")
    if environment.get("kind") == "behavior1k":
        from orbit_embodied.behavior1k import native_instance
        native_instance(reference, sample)
        if definition.get("replanSteps", 5) != 1:
            raise ValueError("BEHAVIOR requires one native action per query")
    if environment.get("kind") == "behavior1k" and definition["connector"] != "policy-ws":
        raise ValueError("BEHAVIOR requires its bound native policy-ws profile")
    return {"trialId": trial["id"], "sample": sample, "episodeId": episode_id,
            "binding": binding, "policy": definition, "timeoutMin": trial.get("timeoutMin", 20),
            "implementationDigest": implementation}


def simulator_resources(config, kind):
    memory_gb = {"robocasa-v02": 20, "chores": 16, "hssd-ov": 16, "behavior1k": 32,
                 "robomme": 16}.get(kind, 8)
    resources = {"gpus": int(config.get("simGpus", "0")), "cpus": 4, "memGB": memory_gb}
    if kind in ("robolab", "robodojo", "behavior1k"):
        resources["gpuModels"] = ["RTX", "L4", "L40", "L40S", "A10", "A40"]
    if "simGpuMemGB" in config:
        memory = float(config["simGpuMemGB"])
        if resources["gpus"] < 1 or not math.isfinite(memory) or memory <= 0:
            raise ValueError("simGpuMemGB needs a GPU simulator and a finite positive budget")
        resources["gpuMemGB"] = memory
    return resources


def solve_spec(trial, config, environment, destination):
    gl_platform = "egl" if config.get("renderer") == "vulkan" else config.get("renderer", "osmesa")
    resources = simulator_resources(config, environment.get("kind"))
    if environment.get("kind") in ("eb-navigation", "chores", "hssd-ov", "robotwin"):
        gpu = trial.get("options", {}).get("gpuId")
        if gpu is not None:
            if not gpu or "," in gpu or resources["gpus"] != 1:
                raise ValueError("gpuId must name a single GPU for the native simulator")
            resources["gpuIds"] = [gpu]
    mounts = [{"source": str(destination), "target": "/orbit-embodied", "mode": "ro"}]
    libero_kind = environment.get("kind")
    libero_path = "/opt/" + libero_kind + ":" if libero_kind in ("libero-pro", "libero-mem") else ""
    native_path = "/opt/seenav:" if libero_kind == "eb-navigation" else ""
    assets = environment.get("assets")
    if assets:
        mounts.append({"dataset": assets["dataset"], "target": assets["target"], "mode": "ro"})
    return {"spec": {"image": config["image"], "entrypoint": config.get("python", "/.venv/bin/python"),
                     "command": ["/orbit-embodied/run.py", "solve", "/orbit-embodied/request.json", "/orbit/output/episode"],
                     "env": {"PYTHONPATH": "/orbit-embodied/python:" + native_path + libero_path + "/opt/libero-plus:/opt/vlabench:/app/packages/openpi-client/src:/app/third_party/libero:/opt/gr00t:/opt/libero:/opt/simpler:/opt/simpler/ManiSkill2_real2sim:/opt/orbit/rlinf",
                             **({"OMNIGIBSON_HEADLESS": "True", "OMNIGIBSON_DATA_PATH": "/behavior-data", "OMNIGIBSON_APPDATA_PATH": "/tmp/behavior-appdata"} if environment.get("kind") == "behavior1k" else {}),
                             **({"MUJOCO_GL": gl_platform, "PYOPENGL_PLATFORM": gl_platform}
                                if gl_platform not in ("xvfb-glx", "pybullet-direct")
                                and environment.get("kind") != "eb-navigation" else {})},
                     "resources": resources,
                     **({"workdir": str(Path(assets["target"]).parent)} if libero_kind in ("robotwin", "robodojo") else {}),
                     **({"workdir": "image"} if libero_kind == "chores" else {}),
                     "timeoutMin": trial.get("timeoutMin", 20), "root": True,
                     "tags": {"embodied_evidence": "4" if environment.get("protocol") == "diffusion-policy" else "2",
                              "embodied_reference": config["profileDigest"]},
                     "mounts": mounts}}


def validate_plan(req):
    reference = reference_profile(req["benchmark"]["config"])
    check_plan_resets(req["samplePlan"]["items"], reference)
    return {"ok": True}


def solve(req):
    _, config, reference = settings(req)
    environment = reference.get("environment", {})
    leader = req["trial"]
    implementation = config["implementationDigest"]
    snapshot = {"reference": reference, "referenceDigest": config["profileDigest"]}
    if not req.get("batch"):
        episode_id = leader["id"] + "." + uuid.uuid4().hex
        payload = solve_member(leader, reference, implementation, episode_id)
        destination = stage(req)
        reply = solve_spec(leader, config, environment, destination)
        (destination / "request.json").write_text(json.dumps({**payload, **snapshot}, allow_nan=False))
        return reply
    batch = req["batch"]
    plan, trials = batch["plan"], batch["trials"]
    if digest({key: value for key, value in plan.items() if key != "digest"}) != plan["digest"]:
        raise ValueError("batch plan digest mismatch")
    if not 1 <= len(trials) == len(plan["members"]) <= 128 or trials[0] != req["trial"]:
        raise ValueError("batch membership or leader mismatch")
    if environment.get("kind") in ("rlbench", "behavior1k"):
        raise ValueError("This native recipe requires a fresh simulator process per episode")
    if environment.get("kind") in GENERATED_ENVIRONMENTS:
        check_distinct_resets([trial["sample"] for trial in trials], reference)
    payloads = []
    for index, (trial, member) in enumerate(zip(trials, plan["members"])):
        if (trial["id"] != member["trialId"] or trial["sampleRef"] != member["sampleRef"]
                or trial.get("batch") != {"plan": plan, "index": index}
                or trial["method"] != leader["method"]
                or trial["binding"] != leader["binding"]
                or trial.get("options") != leader.get("options")):
            raise ValueError("batch trial differs from the frozen membership or method")
        payloads.append(solve_member(trial, reference, implementation, member["episodeId"]))
    destination = stage(req)
    reply = solve_spec(leader, config, environment, destination)
    payload = {**snapshot, "plan": plan, "episodes": payloads}
    (destination / "batch-request.json").write_text(json.dumps(payload, allow_nan=False))
    reply["spec"]["command"] = ["/orbit-embodied/run.py", "batch", "/orbit-embodied/batch-request.json", "/orbit/output"]
    reply["spec"]["timeoutMin"] = sum(payload["timeoutMin"] for payload in payloads)
    tags = reply["spec"]["tags"]
    if tags["embodied_evidence"] == "2":
        tags["embodied_evidence"] = "3"
    return reply


def episode_path(req):
    batch = req["trial"].get("batch")
    return "episodes/" + batch["plan"]["members"][batch["index"]]["episodeId"] if batch else "episode"


def verification_expectation(req, *, reference=None):
    trial, run = req["trial"], req["solve"]["run"]
    params, tags = run["spec"]["params"], run["spec"]["tags"]
    batch = trial.get("batch")
    fields = (("method", trial["method"]["name"]), ("phase", "solve"))
    if batch:
        plan, index = batch["plan"], batch["index"]
        member = plan["members"][index]
        if (plan["digest"] != digest({key: value for key, value in plan.items() if key != "digest"})
                or member["sampleRef"] != trial["sampleRef"]
                or tags.get("execution_batch") != plan["id"] or tags.get("batch_attempt") != plan["attemptId"]):
            raise ValueError("batch attempt differs from the frozen trial")
        fields += (("batchDigest", plan["digest"]),)
        execution_trial = member["trialId"]
    else:
        fields += (("sampleRef", trial["sampleRef"]), ("task", trial["task"]))
        execution_trial = tags.get("execution_trial") or tags.get("source_trial") or tags.get("trial")
    for key, value in fields:
        if params.get(key) != value:
            raise ValueError("solve Run differs from the frozen trial: " + key)
    check_sample(trial["sample"], trial["sampleRef"])
    config = req["benchmark"]["config"]
    if reference is None:
        reference = reference_profile(config)
    if not execution_trial or not trial.get("binding") or not trial["method"].get("policySnapshot"):
        raise ValueError("missing frozen verification context")
    version = int(tags.get("embodied_evidence", "1"))
    legacy = version in (1, 2, 3) and bool(batch) == (version == 3)
    native_done = version == 4 and reference.get("environment", {}).get("protocol") == "diffusion-policy"
    if not (legacy or native_done):
        raise ValueError("unsupported embodied evidence version")
    reference_digest = tags.get("embodied_reference")
    if reference_digest is not None and (version < 2 or reference_digest != config["profileDigest"]):
        raise ValueError("solve Run reference differs from the frozen registration")
    snapshot = {"reference": reference} if reference_digest is None else {"referenceDigest": reference_digest}
    return {"version": 1 if reference_digest is None else 2, "trialId": trial["id"], "sample": trial["sample"],
            "binding": trial["binding"], "policy": trial["method"]["policySnapshot"],
            **snapshot, "solveImplementationDigest": config["implementationDigest"],
            "solveRunId": run["id"], "executionTrialId": execution_trial,
            "evidenceVersion": version, "verifierDigest": implementation_digest(),
            **({"batch": batch} if batch else {})}


def verify(req):
    config = req["benchmark"]["config"]
    if not pinned(config["image"]):
        raise ValueError("verification image must be pinned")
    expected = verification_expectation(req)
    destination = stage(req)
    (destination / "verify-request.json").write_text(json.dumps(expected, allow_nan=False))
    return {"spec": {"image": config["image"], "entrypoint": config.get("python", "/.venv/bin/python"),
                     "command": ["/orbit-embodied/run.py", "verify", "/solve/" + episode_path(req), "/orbit/output/verified.json",
                                 "/orbit-embodied/verify-request.json"],
                     "env": {"PYTHONPATH": "/orbit-embodied/python"},
                     "resources": {"gpus": 0, "cpus": 1, "memGB": 1}, "timeoutMin": 2,
                     "network": False,
                     "mounts": [{"source": str(destination), "target": "/orbit-embodied", "mode": "ro"},
                                {"source": req["solve"]["output"], "target": "/solve", "mode": "ro"}]}}


def score(req):
    try:
        result = json.loads((Path(req["verify"]["output"]) / "verified.json").read_text())
        verification = json.loads((Path(req["verify"]["output"]) / "verification.json").read_text())
        prefix = episode_path(req)
        native = json.loads((Path(req["solve"]["output"]) / prefix / "native-result.json").read_text())
        if result != native or result["sampleRef"] != req["trial"]["sampleRef"]:
            raise ValueError("verifier and native evidence disagree")
        if verification["sampleRef"] != result["sampleRef"] or verification["episodeId"] != result["episodeId"]:
            raise ValueError("verification identity differs from the episode")
        reference = reference_profile(req["benchmark"]["config"])
        expected = verification_expectation(req, reference=reference)
        if (verification.get("solveRunId") != expected["solveRunId"]
                or verification.get("trialId") != expected["trialId"]
                or verification.get("implementationDigest") != expected["verifierDigest"]
                or verification.get("expectationDigest") != digest(expected)):
            raise ValueError("verification belongs to another frozen trial or solve Run")
        if not result["valid"]:
            return invalid(result.get("failure", "scorer_error"), *result["issues"])
        if (reference.get("environment", {}).get("kind") == "robomme"
                and result["native"]["nativeStatus"] == "error"):
            # Archived Solve evidence used to mark this status valid.
            return invalid("env_step", "RoboMME simulator error recorded by the archived Solve")
        files = [
            {"label": "Native episode", "phase": "solve", "path": prefix + "/native-result.json", "kind": "json"},
            {"label": "Resolved binding", "phase": "solve", "path": prefix + "/resolved-binding.json", "kind": "json"},
            {"label": "Verifier identity", "phase": "verify", "path": "verification.json", "kind": "json"},
        ]
        if (Path(req["solve"]["output"]) / "implementation/manifest.json").is_file():
            files.append({"label": "Driver implementation", "phase": "solve", "path": "implementation/manifest.json", "kind": "json"})
        if (Path(req["solve"]["output"]) / prefix / "video.mp4").is_file():
            files.append({"label": "Episode video", "phase": "solve", "path": prefix + "/video.mp4"})
        if (Path(req["verify"]["output"]) / "orbit-trajectory.json").is_file():
            files.append({"label": "Episode timeline", "phase": "verify", "path": "orbit-trajectory.json", "kind": "episode"})
        if req["trial"].get("batch"):
            files.append({"label": "Fixed solve batch", "phase": "solve", "path": "batch-plan.json", "kind": "json"})
        environment = reference.get("environment", {})
        kind = environment.get("kind")
        if kind == "calvin":
            completed = result["native"]["completedSubtasks"]
            metrics = {CALVIN_COMPLETED_SUBTASKS: completed,
                       **{f"success_at_{n}": int(completed >= n) for n in range(1, 6)}}
            return valid(completed, 5, metrics=metrics,
                         issues=result["issues"], review={"files": files})
        if kind == "robodojo":
            for side in ("left", "right"):
                path = prefix + f"/cam_{side}_wrist.mp4"
                if (Path(req["solve"]["output"]) / path).is_file():
                    files.append({"label": side.title() + " wrist video", "phase": "solve", "path": path})
            metrics = {"success_rate": int(result["success"])}
            if result["native"]["processScore"] is not None:
                metrics["process_score"] = result["native"]["processScore"]
            return valid(result["native"]["score"], metrics=metrics,
                         issues=result["issues"], review={"files": files})
        if kind == "robolab":
            progress = result["native"].get("progress")
            metrics = {} if progress is None else {"progress_score": progress}
            if not result["success"] and progress is not None:
                metrics["failure_progress"] = progress
            return valid(int(result["success"]), metrics=metrics, issues=result["issues"], review={"files": files})
        if kind == "libero-mem":
            native = result["native"]
            completed, total = native["completedSubgoals"], native["totalSubgoals"]
            return valid(completed, total, metrics={MEM_SUBGOAL_RATE: completed / total,
                         "success_rate": int(result["success"])}, issues=result["issues"], review={"files": files})
        if kind == "behavior1k":
            return valid(result["native"]["score"], metrics={"success_rate": int(result["success"])},
                         issues=result["issues"], review={"files": files})
        if kind == "cliport":
            return valid(result["native"]["totalReward"], metrics={"success_rate": int(result["success"])},
                         issues=result["issues"], review={"files": files})
        success = int(result["success"])
        metrics = None
        if kind == "vlabench":
            metrics = result["native"]["metrics"]
        elif kind == "vima-bench" and "maxResetAttempts" in environment:
            metrics = {"reset_attempts": result["native"]["resetAttempts"]}
        elif kind == "libero-plus":
            metrics = {metric_name(result["native"]["perturbation"]): success}
        elif kind == "vla-arena":
            level = environment["catalog"][req["trial"]["sample"]["taskId"]]["level"]
            metrics = {f"success_l{level}": success}
            if reports_arena_safety_cost(environment):
                cost = result["native"]["safetyCost"]
                metrics.update({"safety_cost": cost, f"safety_cost_l{level}": cost})
        elif kind == "colosseum-v2":
            metrics = {"success_at_end": int(result["native"]["successAtEnd"])}
        elif kind in ("maniskill3", "maniskill3-tabletop") and environment.get("protocol") == "full-horizon":
            metrics = {"success_once": success, "success_at_end": int(result["native"]["successAtEnd"])}
        elif kind == "metaworld" and environment.get("protocol") == "mt50":
            metrics = {"episode_return": result["native"]["episodeReturn"]}
        elif environment.get("simplerPaper") and environment["simplerRobot"] == "widowx":
            metrics = {"partial_success": int(result["native"]["sourceGrasped"])}
        elif kind == "bigym2":
            metrics = {"fall_rate": int(result["native"]["fell"])}
        elif kind == "molmospaces" and reference["parameters"].get("reportAnySuccess"):
            metrics = {"success_at_end": success, "success_any": int(result["native"]["successAny"])}
        elif kind == "eb-navigation":
            task = req["trial"]["sample"]["taskId"]
            split = environment["taskTags"][task]["split"]
            metrics = {split + "_success": success, "steps": result["steps"],
                       "distance_to_target": result["native"]["distanceToTarget"]}
        elif kind == "chores":
            metrics = {"steps": result["steps"], "sel": result["native"]["successWeightedLength"]}
        elif kind == "hssd-ov":
            metrics = {"steps": result["steps"], "spl": result["native"]["spl"]}
            distance = result["native"]["distanceToTarget"]
            if distance is not None:
                metrics["distance_to_target"] = distance
        elif kind == "robomme":
            suite = environment["taskTags"][req["trial"]["sample"]["taskId"]]["suite"]
            metrics = {suite + "_success": success}
        return valid(success, metrics=metrics, issues=result["issues"], review={"files": files})
    except Exception as exc:
        return invalid("scorer_error", str(exc))


if __name__ == "__main__":
    sys.exit(main(tasks, solve, verify, score, validate_plan=validate_plan))
