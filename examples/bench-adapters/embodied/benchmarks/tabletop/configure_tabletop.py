"""Register Meta-World MT50, its visual profile, or the RLinf manipulation recipes."""

import argparse
import json
from pathlib import Path
import subprocess
import sys

EMBODIED = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(EMBODIED), str(EMBODIED / "policies/openpi")]

from adapter import HERE, digest, file_digest, implementation_digest
from native_runtime import RLINF_REVISION, image_id
from orbit_embodied.assets import checkpoint_tree_digest, oft_checkpoint_digests, tree_digest
from orbit_embodied.tabletop import MANISKILL_VERSION, METAWORLD_MUJOCO_VERSION, METAWORLD_VERSION
from serve_metaworld import NORMALIZATION_DIR


MANISKILL_TASK = "PutOnPlateInScene25Main-v3"
MANISKILL_SOURCE = "rlinf/envs/sim/maniskill/tasks/put_on_in_scene_multi.py"
METAWORLD_CONFIG = "rlinf/envs/sim/metaworld/metaworld_config.json"


def reference_for(model, source, assets, recipe=None, object_set="train"):
    recipe = recipe or ("mt50" if model == "metaworld" else "rlinf")
    mt50 = recipe in ("mt50", "mt50-visual")
    if model == "maniskill3":
        files = [MANISKILL_SOURCE, "examples/embodiment/config/maniskill_grpo_openvlaoft.yaml",
                 "examples/embodiment/config/env/maniskill_ood_template.yaml",
                 "rlinf/envs/sim/maniskill/maniskill_env.py"]
        environment = {"kind": model, "version": MANISKILL_VERSION, "tasks": [MANISKILL_TASK],
                       "protocol": "full-horizon", "horizon": 80, "controlHz": 5, "objectSet": object_set,
                       "initialStateCounts": {MANISKILL_TASK: 16}, "environmentSeed": 0,
                       "assets": {"dataset": "maniskill3-plate-assets", "target": "/maniskill-data",
                                  "digest": tree_digest(assets)}}
        height, width, replan, settle, camera = 480, 640, 8, 0, "3rd_view_camera"
        action = {"semantic": "widowx-ee-target-delta", "shape": [7],
                  "controller": "arm_pd_ee_target_delta_pose_align2_gripper_pd_joint_pos",
                  "frame": "robot-base", "unit": "controller-normalized", "rotation": "axis-angle",
                  "gripper": "widowx-minus1-close-plus1-open"}
    else:
        files = [METAWORLD_CONFIG, "toolkits/standalone_eval_scripts/openpi/metaworld_eval.py",
                 "rlinf/models/embodiment/openpi/policies/metaworld_policy.py"]
        instructions = json.loads((source / METAWORLD_CONFIG).read_text())["TASK_DESCRIPTIONS"]
        if len(instructions) != 50:
            raise ValueError("Meta-World MT50 requires 50 pinned task instructions")
        environment = {"kind": model, "version": METAWORLD_VERSION, "mujocoVersion": METAWORLD_MUJOCO_VERSION,
                       "tasks": list(instructions), "instructions": instructions,
                       "horizon": 160, "controlHz": 25}
        height, width, replan, settle, camera = 480, 480, 5, 15, "camera-2"
        if mt50:
            environment.update(protocol="mt50", horizon=500, environmentSeed=0,
                               initialStateCounts={task: 50 for task in instructions})
            settle = 0
            if recipe == "mt50":
                replan = 1
        action = {"semantic": "sawyer-ee-delta", "shape": [4], "controller": "metaworld-sawyer-xyz",
                  "frame": "world", "unit": "controller-normalized", "rotation": "fixed",
                  "gripper": "metaworld-signed-gripper"}
    subprocess.run(["git", "-C", str(source), "diff", "--quiet", "HEAD", "--", *files], check=True)
    fields = {"front_rgb": {"semantic": "rgb", "camera": camera, "dtype": "uint8", "layout": "HWC",
                           "shape": [height, width, 3]},
              "instruction": {"semantic": "language-instruction", "dtype": "string", "shape": []}}
    if recipe == "mt50":
        fields = {"state": {"semantic": "metaworld-v3-state-and-mt50-one-hot", "dtype": "float64",
                            "shape": [89], "format": "39 native state values followed by MT50_V3 one-hot task ID"}}
    elif model == "metaworld":
        fields["state"] = {"semantic": "sawyer-ee-position-gripper", "dtype": "float32", "shape": [4],
                           "frame": "world", "unit": "metre-and-normalized-gripper",
                           "order": ["x", "y", "z", "gripper"]}
    native = {"id": "metaworld-mt50-state/1" if recipe == "mt50" else model + "-native/1",
              "observations": fields, "action": action}
    result = {
        "id": f"maniskill3-rlinf-{object_set}/3" if model == "maniskill3" else f"metaworld-{recipe}-reference/4",
        "environment": environment,
        "parameters": {"replanSteps": replan, "settleSteps": settle, "successRule": "last"},
        "benchmarkProfile": native,
        "policyProfile": {**native, "id": model + "-rlinf-input/1"},
        "observationMap": {name: name for name in fields},
        "reference": {"evaluation": {"repository": "https://github.com/RLinf/RLinf", "commit": RLINF_REVISION},
                      "files": {name: file_digest(source / name) for name in files}},
        "randomness": {"referenceEnvironment": "Native task with frozen environment reset seeds.",
                       "referencePolicy": "Published RLinf checkpoint with Torch seed 0 per service.",
                       "comparison": "Orbit records the first native success in each frozen episode."},
        "scoreName": "Meta-World RLinf MT1 success",
        "scoreErrors": "exclude",
    }
    if model == "maniskill3":
        result.update(scoreName=f"ManiSkill3 RLinf Plate-25 {object_set} success once",
                      scoreCoverage={"tasks": [MANISKILL_TASK], "perTask": 16, "firstStates": True})
        result["parameters"]["successRule"] = "any"
        result["randomness"].update(referenceEnvironment="16 RLinf episode IDs from a seed-0 Torch generator.",
                                    comparison="Success once and success at the end of the 80-step rollout.")
    elif mt50:
        result["reference"]["instructions"] = result["reference"]["evaluation"]
        result["reference"]["evaluation"] = {"repository": "https://github.com/Farama-Foundation/Metaworld",
                                             "commit": "v" + METAWORLD_VERSION}
        result.update(scoreUnit="task", scoreName="Meta-World MT50 mean task success" +
                      (" (visual)" if recipe == "mt50-visual" else ""),
                      scoreCoverage={"tasks": environment["tasks"], "perTask": 50, "firstStates": True})
        result["randomness"]["referenceEnvironment"] = "MT50 seed 0 with native random goal selection on each reset."
        if recipe == "mt50":
            result["policyProfile"] = native
            result["randomness"].pop("referencePolicy")
    return result


def policy_for(model, reference, weights, image):
    mani = model == "maniskill3"
    checkpoint = oft_checkpoint_digests(weights)[0] if mani else checkpoint_tree_digest(weights)
    norm = file_digest(weights / ("config.json" if mani else NORMALIZATION_DIR + "/norm_stats.json"))
    command = ["--checkpoint", "/weights", "--checkpoint-digest", checkpoint, "--normalization-digest", norm]
    healthcheck = ["/.venv/bin/python", "/opt/orbit/serve_metaworld.py", "--healthcheck"]
    if mani:
        command = ["/opt/orbit/serve_openvla.py", *command, "--decoding", "rlinf-maniskill", "--unnorm-key", "bridge_orig"]
        healthcheck = ["python", "/opt/orbit/serve_openvla.py", "--healthcheck"]
    name = "openvla-oft-rlinf-maniskill3" if mani else "pi05-rlinf-metaworld"
    return {"name": name, "version": "1", "connector": "policy-ws",
              "replanSteps": reference["parameters"]["replanSteps"], "profile": reference["policyProfile"],
              "checkpointDigest": checkpoint, "normalizationDigest": norm,
              "randomness": {"backend": "torch", "initialSeed": 0, "scope": "service"},
              "weights": {"dataset": name, "target": "/weights"}, "service": {
                  "name": "policy", "image": image_id(image), "gpusOf": "main", "gpus": 0,
                  "gpuMemGB": 24, "memGB": 32, "cpus": 4, "command": command,
                  "healthcheck": {"command": healthcheck, "intervalSec": 5, "timeoutSec": 5,
                                  "startPeriodSec": 300, "retries": 90},
              }}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", choices=("maniskill3", "metaworld"), required=True)
    parser.add_argument("--recipe", choices=("mt50", "mt50-visual", "rlinf"))
    parser.add_argument("--object-set", choices=("train", "test", "all"), help="Plate-25 object and overlay split")
    parser.add_argument("--reference-source", type=Path, required=True)
    parser.add_argument("--benchmark-only", action="store_true")
    parser.add_argument("--weights", type=Path)
    parser.add_argument("--assets", type=Path)
    parser.add_argument("--policy-image")
    parser.add_argument("--benchmark-image", required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    mani = args.model == "maniskill3"
    recipe = args.recipe or ("rlinf" if mani else "mt50" if args.benchmark_only else "mt50-visual")
    if args.object_set and not mani:
        parser.error("--object-set requires --model maniskill3")
    if mani and recipe != "rlinf":
        parser.error("MT50 recipes require --model metaworld")
    if not args.benchmark_only and recipe == "mt50":
        parser.error("the RLinf checkpoint requires --recipe mt50-visual or --recipe rlinf")
    if mani and not args.assets:
        parser.error("ManiSkill3 requires the native simulator assets")
    if not args.benchmark_only and not (args.weights and args.policy_image):
        parser.error("policy registration requires --weights and --policy-image")
    root = args.reference_source.resolve()
    if subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip() != RLINF_REVISION:
        raise ValueError("expected the pinned RLinf reference checkout")
    object_set = args.object_set or "train"
    reference = reference_for(args.model, root, args.assets, recipe, object_set)
    plate = "maniskill3-plate25" + ("" if object_set == "train" else "-" + object_set)
    benchmark = {"name": f"{plate}-native" if mani else f"metaworld-{recipe}-native",
                 "path": str(root), "adapter": str(HERE / "adapter.py"), "config": {
                     "image": image_id(args.benchmark_image), "python": "/usr/local/bin/python",
                     "reference": json.dumps(reference),
                     "profileDigest": digest(reference), "implementationDigest": implementation_digest(),
                     "simGpus": "0" if recipe == "mt50" else "1",
                     **({} if recipe == "mt50" else {"simGpuMemGB": "8" if mani else "4"}),
                     "renderer": "vulkan" if mani else "osmesa" if recipe == "mt50" else "egl",
                 }}
    args.output_dir.mkdir(parents=True, exist_ok=True)
    outputs = {"benchmark": benchmark, "reference": reference}
    if not args.benchmark_only:
        outputs["policy"] = policy_for(args.model, reference, args.weights, args.policy_image)
    for name, value in outputs.items():
        (args.output_dir / (name + ".json")).write_text(json.dumps(value, indent=2) + "\n")


if __name__ == "__main__":
    main()
