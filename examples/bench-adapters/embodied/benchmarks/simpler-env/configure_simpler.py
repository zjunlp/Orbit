"""Register a native SimplerEnv suite independently of any model weights."""

import argparse
import ast
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from adapter import HERE, check_source, digest, file_digest, implementation_digest
from native_runtime import image_id
from orbit_embodied.simpler import initial_state_count

SIMPLER = "external_dependencies/SimplerEnv/"
PROFILES = {
    "google-prepackaged": "Google Robot prepackaged",
    "widowx-prepackaged": "WidowX prepackaged",
    "google-visual-matching": "Google Robot Visual Matching",
    "google-variant-aggregation": "Google Robot Variant Aggregation",
    "widowx-visual-matching": "WidowX Visual Matching",
}


def prepackaged_catalog(source, robot):
    tree = ast.parse((source / SIMPLER / "simpler_env/__init__.py").read_text())
    environments = next(node.value for node in tree.body if isinstance(node, ast.Assign)
                        and any(isinstance(target, ast.Name) and target.id == "ENVIRONMENTS"
                                for target in node.targets))
    prefix = "google_robot_" if robot == "google" else "widowx_"
    return [task for task in ast.literal_eval(environments) if task.startswith(prefix)]


def expand_sweeps(families, robot, recipe="groot"):
    scenes = {}
    for name, family in families.items():
        defaults = family["defaults"]
        for group in family["groups"]:
            for task, variant in group["tasks"].items():
                rows = []
                for setting in group["settings"]:
                    if recipe != "groot":
                        if name == "coke-can" and "simHz" in setting and setting["simHz"] != (501 if recipe == "octo" else 513):
                            continue
                        # The upstream score script excludes the camera robustness experiments.
                        if "AltGoogleCamera" in setting.get("env", ""):
                            continue
                    build = {**defaults.get("build", {}), **variant.get("build", {}), **setting.get("build", {})}
                    rows.append({**defaults, **variant, **setting, "build": build})
                if recipe == "octo" and robot == "widowx":
                    rows = [{**row, "octoInitRng": seed} for seed in (0, 2, 4) for row in rows]
                scenes[f"simpler_env_{robot}/{task}"] = rows
    return scenes


def reference_for(profile, root, recipe="groot"):
    robot = profile.split("-", 1)[0]
    reference = json.loads((HERE / f"profiles/groot-{robot}.json").read_text())
    reference["id"] = f"simpler-{profile}-reference/1"
    reference["scoreName"] = f"SimplerEnv {PROFILES[profile]} native success"
    reference["environment"]["simplerRobot"] = robot
    sources = reference["reference"]
    sources["wrapper"] = sources["evaluation"]
    sources["evaluation"] = {"repository": "https://github.com/squarefk/SimplerEnv",
                             "commit": sources["simpler"]["commit"]}
    if profile.endswith("-prepackaged"):
        names = prepackaged_catalog(root, robot)
        reference["environment"]["tasks"] = [f"simpler_env_{robot}/{name}" for name in names]
        if robot == "widowx":
            reference["environment"]["controlRates"] = {
                f"simpler_env_widowx/widowx_{motion}_drawer": 3 for motion in ("open", "close")
            }
    else:
        sweep = json.loads((HERE / "profiles/simpler-sweeps.json").read_text())
        prefix = SIMPLER + "ManiSkill2_real2sim/"
        sources["files"].update({SIMPLER + name: checksum for name, checksum in sweep["files"].items()})
        scenes = expand_sweeps(sweep["profiles"][profile], robot, recipe)
        for overlay in {row["overlay"] for rows in scenes.values() for row in rows if "overlay" in row}:
            filename = prefix + "data/" + overlay
            sources["files"][filename] = file_digest(root / filename)
        environment = reference["environment"]
        environment.pop("horizon")
        environment["reset"] = "environmentSeed,sceneGrid[initialStateId]"
        environment["tasks"] = list(scenes)
        environment["simplerScenes"] = scenes
        environment["horizons"] = {}
        for task, rows in scenes.items():
            (horizon,) = {row["horizon"] for row in rows}
            (rate,) = {row["controlHz"] for row in rows}
            if rate != reference["parameters"]["controlHz"]:
                raise ValueError("sweep control frequency differs from the robot reference")
            environment["horizons"][task] = horizon
        reference["scoreUnit"] = "task"
        if recipe != "groot":
            paper_profile(reference, profile, root, recipe)
    reference["scoreErrors"] = "exclude"
    return reference


def score_group(task):
    name = task.split("/", 1)[1]
    for prefix, label in (("google_robot_pick_", "Pick Coke Can"), ("google_robot_open_", "Open Drawer"),
                          ("google_robot_close_", "Close Drawer"), ("google_robot_place_", "Apple in Drawer"),
                          ("google_robot_move_", "Move Near")):
        if name.startswith(prefix):
            return label
    return name


def paper_profile(reference, profile, root, recipe):
    use_policy_termination(reference, root)
    environment = reference["environment"]
    robot = environment["simplerRobot"]
    environment["simplerPaper"] = recipe
    tasks = environment["tasks"]
    reference.update(id=f"simpler-{profile}-{recipe}-reference/1",
                     scoreName=f"SimplerEnv {PROFILES[profile]} ({recipe})",
                     scoreGroups={task: score_group(task) for task in tasks}, scoreGroupOnly=True,
                     scoreCoverage={"tasks": tasks, "firstStates": True,
                                    "counts": {task: initial_state_count(environment, task) for task in tasks}})
    binding = reference["benchmarkProfile"]
    binding["id"] = f"simpler-{robot}-paper/1"
    height, camera = (512, "overhead_camera") if robot == "google" else (480, "3rd_view_camera")
    fields = {"image": {"semantic": "rgb", "dtype": "uint8", "shape": [height, 640, 3],
                        "camera": camera, "layout": "HWC"},
              "instruction": {"semantic": "language-instruction", "dtype": "string", "shape": []}}
    if robot == "widowx":
        reference["scoreGroupMetric"] = "partial_success"
    if robot == "widowx" and recipe == "octo":
        binding["id"] = "simpler-widowx-octo/1"
        fields["octo_init_rng"] = {"semantic": "octo-initial-rng-key", "dtype": "int32", "shape": [1]}
    binding["observations"] = fields
    binding["action"]["order"] = ["x", "y", "z", "rx", "ry", "rz", "gripper", "terminate"]
    reference["observationMap"] = {key: key for key in fields}
    reference["parameters"]["renderSize"] = 640


def use_policy_termination(reference, root):
    environment = reference["environment"]
    environment["policyTermination"] = True
    environment["success"] = "last native done at final policy stop or time limit"
    profile = reference["benchmarkProfile"]
    profile["id"] = f"simpler-{environment['simplerRobot']}-policy-termination/1"
    action = profile["action"]
    action.update(semantic="simpler-native-action-and-terminate", shape=[8],
                  unit="translation:metre;rotation:radian;terminate:positive",
                  gripper="native-controller-action", order=[*action["order"], "terminate"])
    reference["policyProfile"] = profile
    reference["parameters"].update(replanSteps=1, successRule="last")
    evaluator = SIMPLER + "simpler_env/evaluation/maniskill2_evaluator.py"
    files = reference["reference"]["files"]
    if evaluator not in files:
        files[evaluator] = file_digest(root / evaluator)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--reference-source", type=Path, required=True)
    parser.add_argument("--profile", choices=PROFILES, required=True)
    parser.add_argument("--recipe", choices=("octo", "rt1", "groot"),
                        help="Fixed sweeps default to Octo. Prepackaged environments use GR00T.")
    parser.add_argument("--benchmark-image", required=True)
    parser.add_argument("--disable-rt-denoiser", action="store_true",
                        help="Register a separate RT profile without OptiX denoising")
    parser.add_argument("--policy-termination", action="store_true",
                        help="Use native 7-D actions plus the RT-1/Octo termination output")
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    root = args.reference_source.resolve()
    profile = args.profile
    recipe = args.recipe or ("groot" if args.policy_termination or profile.endswith("-prepackaged") else "octo")
    if recipe != "groot" and profile.endswith("-prepackaged"):
        parser.error("Octo and RT-1 require a published Visual Matching or Variant Aggregation grid")
    reference = reference_for(profile, root, recipe)
    if recipe != "groot":
        profile += "-" + recipe
    elif args.policy_termination:
        if "simplerScenes" not in reference["environment"]:
            parser.error("--policy-termination requires a published scene grid")
        use_policy_termination(reference, root)
        profile += "-stop"
        reference["id"] = f"simpler-{profile}-reference/1"
        reference["scoreName"] = f"SimplerEnv {PROFILES[args.profile]} policy stop success"
    if args.disable_rt_denoiser:
        if args.profile == "widowx-visual-matching":
            parser.error("the WidowX Visual Matching sweep does not use ray tracing")
        profile += "-no-rt-denoiser"
        reference["id"] = f"simpler-{profile}-reference/1"
        suffix = " (no OptiX)" if args.policy_termination or args.profile == "google-variant-aggregation" else " (RT denoising disabled)"
        reference["scoreName"] += suffix
        reference["environment"]["rtDenoiser"] = False
    source = reference["reference"]
    check_source(root, source["wrapper"], source["files"])
    check_source(root / SIMPLER, source["evaluation"], {})
    check_source(root / SIMPLER / "ManiSkill2_real2sim",
                 {"commit": source["simpler"]["maniskillCommit"], "repository": "ManiSkill2_real2sim"}, {})
    benchmark = {
        "name": f"simpler-{profile}-native",
        "adapter": str(HERE / "adapter.py"),
        "path": str(root),
        "config": {"image": image_id(args.benchmark_image), "python": "/usr/local/bin/python",
                   "reference": json.dumps(reference), "profileDigest": digest(reference),
                   "implementationDigest": implementation_digest(),
                   "simGpus": "1", "simGpuMemGB": "4.0", "renderer": "vulkan"},
    }
    args.output_dir.mkdir(parents=True, exist_ok=True)
    for name, value in (("benchmark.json", benchmark), ("reference.json", reference)):
        (args.output_dir / name).write_text(json.dumps(value, indent=2) + "\n")


if __name__ == "__main__":
    main()
