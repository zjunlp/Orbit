"""Register the original CALVIN challenge or the longer RLinf evaluation."""

import argparse
import json
from pathlib import Path
import subprocess
import sys

EMBODIED = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(EMBODIED), str(EMBODIED / "policies/openpi")]

from adapter import HERE, digest, file_digest, implementation_digest
from native_runtime import RLINF_REVISION, image_id
from orbit_embodied.assets import checkpoint_tree_digest
from serve_metaworld import CALVIN_NORMALIZATION_DIR


CALVIN_REVISION = "fa03f01f19c65920e18cf37398a9ce859274af76"
CATALOG_DIGEST = "sha256:470dbc03dde1496267a1fb6be63410dbc0cda05a72eec0bdf26dbba477a7848b"
FILES = ("toolkits/standalone_eval_scripts/openpi/calvin_eval.py",
         "rlinf/envs/sim/calvin/utils.py",
         "rlinf/envs/sim/calvin/calvin_cfg/.hydra/merged_config.yaml",
         "rlinf/models/embodiment/openpi/policies/calvin_policy.py",
         "rlinf/models/embodiment/openpi/dataconfig/calvin_dataconfig.py")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--reference-source", type=Path, required=True)
    parser.add_argument("--sequence-catalog", type=Path, required=True)
    parser.add_argument("--recipe", choices=("upstream", "rlinf"), default="upstream")
    parser.add_argument("--split", choices=("abc-d", "d-d", "abcd-d"), default="abc-d")
    parser.add_argument("--benchmark-only", action="store_true")
    parser.add_argument("--weights", type=Path)
    parser.add_argument("--benchmark-image", required=True)
    parser.add_argument("--policy-image")
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    if args.benchmark_only:
        if args.weights or args.policy_image:
            parser.error("policy arguments cannot be used with --benchmark-only")
    elif not (args.weights and args.policy_image):
        parser.error("policy registration requires --weights and --policy-image")
    elif args.split != "abc-d":
        parser.error("the bundled RLinf policy was trained on ABC. Use --benchmark-only for other splits")
    root = args.reference_source.resolve()
    git = ["git", "-C", str(root)]
    if subprocess.check_output(git + ["rev-parse", "HEAD"], text=True).strip() != RLINF_REVISION:
        raise ValueError("expected the pinned RLinf CALVIN reference")
    subprocess.run(git + ["diff", "--quiet", "HEAD", "--", *FILES], check=True)
    catalog = json.loads(args.sequence_catalog.read_text())
    if digest(catalog) != CATALOG_DIGEST:
        raise ValueError("expected the pinned CALVIN 1,000-sequence catalog with native states and instructions")

    reference = reference_for(args.recipe, args.split, catalog, root)
    benchmark = {"name": "calvin-" + args.split + ("-rlinf" if args.recipe == "rlinf" else "") + "-native",
                 "path": str(root), "adapter": str(HERE / "adapter.py"), "config": {
                     "image": image_id(args.benchmark_image), "python": "/usr/local/bin/python",
                     "reference": json.dumps(reference, separators=(",", ":")), "profileDigest": digest(reference),
                     "implementationDigest": implementation_digest(), "simGpus": "1", "simGpuMemGB": "4",
                     "renderer": "egl",
                 }}
    outputs = {"benchmark": benchmark, "reference": reference}
    if not args.benchmark_only:
        outputs["policy"] = policy_for(args, reference)
    args.output_dir.mkdir(parents=True, exist_ok=True)
    for name, value in outputs.items():
        (args.output_dir / (name + ".json")).write_text(json.dumps(value, separators=(",", ":")) + "\n")


def reference_for(recipe, split, catalog, root):
    task = "calvin-" + split
    steps = 360 if recipe == "upstream" else 480
    rlinf = {"repository": "https://github.com/RLinf/RLinf", "commit": RLINF_REVISION}
    original = {"repository": "https://github.com/mees/calvin", "commit": CALVIN_REVISION}
    fields = {
        "front_rgb": {"semantic": "rgb", "camera": "static", "dtype": "uint8", "layout": "HWC",
                      "shape": [200, 200, 3]},
        "wrist_rgb": {"semantic": "rgb", "camera": "gripper", "dtype": "uint8", "layout": "HWC",
                      "shape": [84, 84, 3]},
        "state": {"semantic": "calvin-ee-position-euler-gripper-width", "dtype": "float32", "shape": [7],
                  "frame": "world", "unit": "metres-radians-and-gripper-width",
                  "order": ["x", "y", "z", "roll", "pitch", "yaw", "gripper"]},
        "instruction": {"semantic": "language-instruction", "dtype": "string", "shape": []},
    }
    action = {"semantic": "calvin-relative-ee-and-gripper", "shape": [7],
              "controller": "calvin-relative-tcp", "frame": "calvin-world",
              "unit": "controller-normalized", "rotation": "delta-euler", "gripper": "signed-open-close"}
    profile = {"id": "calvin-native/1", "observations": fields, "action": action}
    return {
        "id": f"{task}-{recipe}/2",
        "environment": {"kind": "calvin", "protocol": recipe, "tasks": [task], "horizon": 5 * steps, "catalog": catalog},
        "parameters": {"replanSteps": 5, "settleSteps": 0, "subtaskSteps": steps, "successRule": "last",
                       "resetPolicyOnSubtask": recipe == "upstream"},
        "benchmarkProfile": profile,
        "policyProfile": {**profile, "id": "calvin-pi05-input/1"},
        "observationMap": {name: name for name in fields},
        "reference": {"evaluation": original if recipe == "upstream" else rlinf, "scene": rlinf,
                      "simulator": {"repository": "https://github.com/mees/calvin_env",
                                    "commit": "1431a46bd36bde5903fb6345e68b5ccc30def666"},
                      "files": {name: file_digest(root / name) for name in FILES}},
        "randomness": {"referenceEnvironment": "Native scene D catalog from CALVIN get_sequences(1000).",
                       "referencePolicy": "Torch seed 0 per policy service."},
        "scoreName": f"CALVIN {split.upper()} mean completed subtasks ({steps} steps each)",
        "scoreErrors": "exclude",
        "scoreCoverage": {"tasks": [task], "perTask": 1000, "firstStates": True},
    }


def policy_for(args, reference):
    checkpoint = checkpoint_tree_digest(args.weights)
    normalization = file_digest(args.weights / CALVIN_NORMALIZATION_DIR / "norm_stats.json")
    name = "pi05-rlinf-calvin-abc-d"
    return {"name": name, "version": "1", "connector": "policy-ws", "replanSteps": 5,
              "profile": reference["policyProfile"], "checkpointDigest": checkpoint,
              "normalizationDigest": normalization, "randomness": {"backend": "torch", "initialSeed": 0, "scope": "service"},
              "weights": {"dataset": name, "target": "/weights"}, "service": {
                  "name": "policy", "image": image_id(args.policy_image), "gpusOf": "main", "gpus": 0,
                  "gpuMemGB": 24, "memGB": 32, "cpus": 4,
                  "command": ["--recipe", "calvin", "--checkpoint", "/weights", "--checkpoint-digest", checkpoint,
                              "--normalization-digest", normalization],
                  "healthcheck": {"command": ["/.venv/bin/python", "/opt/orbit/serve_metaworld.py", "--healthcheck"],
                                  "intervalSec": 5, "timeoutSec": 5, "startPeriodSec": 300, "retries": 90},
              }}


if __name__ == "__main__":
    main()
