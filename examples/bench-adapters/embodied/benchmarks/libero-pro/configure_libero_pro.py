"""Build and register the twenty native LIBERO-PRO leaderboard conditions."""

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from adapter import HERE, check_source, digest, file_digest, implementation_digest
from native_runtime import MANIFEST_LABEL, export_source, image_id, require_image
from orbit_embodied.assets import tree_digest
from orbit_embodied.libero_pro_catalog import INITIAL_STATES, MODES, SCOPES, TASK_ROOT
from orbit_embodied.libero_suites import HORIZONS, LABELS


SOURCE = {"repository": "https://github.com/Zxy-MLlab/LIBERO-PRO",
          "commit": "eafdb809426b13153aa1e4c42d6601844217dfec"}
RELEASE = {"repository": "https://huggingface.co/datasets/zhouxueyang/LIBERO-Pro",
           "commit": "c86fc3b8293185a6f373677018ff3e37f8391602",
           "digest": "sha256:c2664d7bf3620da9873f24faec2c7fbb63f21258cb5200971e07d6a3d7d9a2e7"}
SOURCE_FILES = ("evaluation_config.yaml", "perturbation.py", "notebooks/generate_init_states.py",
                "libero/libero/benchmark/libero_suite_task_map.py", "libero/libero/envs/env_wrapper.py")


def copy_release(assets, target):
    for suite, mode in SCOPES:
        if mode == "env":
            continue
        for folder, extension in (("bddl_files", "*.bddl"), ("init_files", "*.pruned_init")):
            relative = Path(folder) / (suite + "_" + mode)
            (target / relative).mkdir(parents=True)
            for path in (assets / relative).glob(extension):
                shutil.copyfile(path, target / relative / path.name)
    if tree_digest(target) != RELEASE["digest"]:
        raise ValueError("expected the 160 released LIBERO-PRO task and initial-state pairs")


def build(args, manifest):
    with tempfile.TemporaryDirectory(prefix="orbit-libero-pro-") as directory:
        source = Path(directory) / "source"
        export_source(args.source, SOURCE, source, ("libero/libero", "libero_ood", "perturbation.py",
                                                    "evaluation_config.yaml"))
        if not args.generated:
            copy_release(args.assets, source / "published")
        label = MANIFEST_LABEL + "=" + json.dumps(manifest, sort_keys=True, separators=(",", ":"))
        subprocess.run(["docker", "build", "--label", "orbit.task=embodied-eval", "--label", label,
                        "--build-context", "libero_pro=" + str(source), "--build-arg", "BENCHMARK_BASE=" + args.base_image,
                        "-f", str(Path(__file__).resolve().with_name("libero-pro.Dockerfile")), "-t", args.build_tag, str(HERE.parents[2])], check=True)


def register(args, image):
    catalog = json.loads(subprocess.check_output([
        "docker", "run", "--rm", "--network", "none", "--label", "orbit.task=embodied-eval",
        image, "-B", "-c", f"print(open({(TASK_ROOT + '/catalog.json')!r}).read())",
    ], text=True))
    if set(catalog) != {suite + "_" + mode for suite, mode in SCOPES} or any(len(rows) != 10 for rows in catalog.values()):
        raise ValueError("unexpected LIBERO-PRO leaderboard catalog")
    recipe = json.loads((HERE / "profiles/openvla-libero.json").read_text())
    source_files = (*SOURCE_FILES, *(path.relative_to(args.source).as_posix()
                                     for path in sorted((args.source / "libero_ood").glob("*.yaml"))))
    files = {name: file_digest(args.source / name) for name in source_files}
    implementation = implementation_digest()
    for suite, mode in SCOPES:
        entries = {suite + ":" + task: row for task, row in catalog[suite + "_" + mode].items()}
        condition = MODES[mode].lower()
        name = f"libero-pro-{LABELS[suite]}-{condition}-native"
        published = not args.generated and mode != "env"
        if any(("stateDigest" in row) != published for row in entries.values()):
            raise ValueError("LIBERO-PRO reset source differs from the requested protocol")
        protocol = "published" if published else "generated"
        environment = {"kind": "libero-pro", "protocol": protocol, "suite": suite, "perturbation": mode,
                       "environmentSeed": 0, "tasks": list(entries), "horizon": HORIZONS[suite],
                       "initialStateCounts": {task: INITIAL_STATES for task in entries},
                       "bddlDigests": {task: row["digest"] for task, row in entries.items()},
                       "initialStateDigests": {task: row.get("stateDigest", row["digest"]) for task, row in entries.items()},
                       "taskTitles": {task: row["instruction"] for task, row in entries.items()},
                       "taskTags": {task: {"perturbation": condition, "resetSource": protocol,
                                           "perturbationApplied": str(row["applied"]).lower()}
                                    for task, row in entries.items()}}
        reference = {"id": name + "-" + protocol + "/2", "environment": environment,
                     "scoreCoverage": {"tasks": list(entries), "perTask": INITIAL_STATES, "firstStates": True},
                     "parameters": recipe["parameters"],
                     "reference": {"evaluation": SOURCE, "files": files,
                                   **({"assets": RELEASE} if published else {}),
                                   "preparation": file_digest(Path(__file__).resolve().with_name("prepare_libero_pro.py"))},
                     "benchmarkProfile": {**recipe["benchmarkProfile"], "id": "libero-pro-panda-raw/1"},
                     "observationMap": recipe["observationMap"], "scoreName": name + " " + protocol + " success"}
        benchmark = {"name": name, "path": str(args.source.resolve()), "adapter": str(HERE / "adapter.py"), "config": {
            "image": image, "python": "/.venv/bin/python", "renderer": "egl" if args.share_gpu else "osmesa",
            **({"simGpus": "1", "simGpuMemGB": "4"} if args.share_gpu else {}),
            "reference": json.dumps(reference, separators=(",", ":")),
            "profileDigest": digest(reference), "implementationDigest": implementation,
        }}
        output = args.output_dir / (LABELS[suite] + "-" + condition)
        output.mkdir(parents=True, exist_ok=True)
        for filename, value in (("benchmark.json", benchmark), ("reference.json", reference)):
            (output / filename).write_text(json.dumps(value, indent=2) + "\n")
        print(name, len(entries), "tasks")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--base-image", required=True)
    parser.add_argument("--output-dir", type=Path)
    parser.add_argument("--assets", type=Path, help="Pinned LIBERO-Pro bddl_files and init_files")
    parser.add_argument("--generated", action="store_true", help="Generate every condition using the perturbators")
    parser.add_argument("--share-gpu", action="store_true")
    operation = parser.add_mutually_exclusive_group(required=True)
    operation.add_argument("--build-tag")
    operation.add_argument("--benchmark-image")
    args = parser.parse_args()
    check_source(args.source, SOURCE, {})
    subprocess.run(["git", "-C", str(args.source), "diff", "--quiet", "HEAD", "--"], check=True)
    manifest = {"kind": "libero-pro", "source": SOURCE["commit"], "base": image_id(args.base_image),
                "dockerfile": file_digest(Path(__file__).resolve().with_name("libero-pro.Dockerfile")),
                "prepare": file_digest(Path(__file__).resolve().with_name("prepare_libero_pro.py")), "entrypoint": ["/.venv/bin/python"]}
    if not args.generated:
        manifest["assets"] = RELEASE
    if args.build_tag:
        if not args.generated and not args.assets:
            parser.error("--build-tag requires --assets or the explicit --generated recipe")
        build(args, manifest)
    elif args.output_dir:
        register(args, require_image(args.benchmark_image, manifest))
    else:
        parser.error("--output-dir is required when registering")


if __name__ == "__main__":
    main()
