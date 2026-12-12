#!/usr/bin/env python3
"""Prepare official source assets and Docker images; never launch a benchmark trial."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shlex
import stat
import subprocess
import sys
from tempfile import NamedTemporaryFile
from urllib.parse import urlsplit

from adapter import REVISION, catalog, checked_root, preparation_lock, prepared_digest

GENERATORS = {
    "task01": "build_levels.py", "task02": "build_groups.py", "task03": "build_levels.py",
    "task04": "build_tasks.py", "task05": "build_subtasks.py",
}


def record_preparation(root, *, refresh=False):
    path = root / "orbit-catalog.json"
    lock = preparation_lock(root)
    if refresh:
        previous = json.loads(path.read_text())
        if previous.get("revision") != REVISION or previous.get("digest") != lock["digest"]:
            raise ValueError("prepared RLE task files changed; regenerate and rebuild with prepare.py")
    mode = stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o644
    temp = NamedTemporaryFile(mode="w", dir=root, prefix=".orbit-catalog-", delete=False)
    temporary = Path(temp.name)
    try:
        with temp:
            json.dump(lock, temp, indent=2)
            temp.write("\n")
            os.fchmod(temp.fileno(), mode)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def build_targets(root, family, level="L1"):
    """Native image key, Dockerfile, context and per-layer build flags from the pinned Makefile."""
    base = root / "tasks" / family

    def args(layer, names):
        pins = dict(line.split("=", 1) for line in (root / "sim" / layer / "pins.env").read_text().splitlines()
                    if line and not line.startswith("#"))
        return [word for name in names for word in ("--build-arg", f"{name}={pins[name]}")]

    if family == "task01":
        context = base / "images" / level
        flags = []
        if level != "L1":
            source = Path(os.environ.get("RLEBENCH_PERCEPTION_SOURCE") or os.environ.get("RLEBENCH_PERCEPTION_VENDOR")
                          or root / "third_party/perception").resolve()
            if not all((source / p).is_dir() for p in ("sam3", "contact_graspnet_pytorch", "hf-cache")):
                raise ValueError("Run sim/perception/perception.sh setup with authorized weights first")
            flags = ["--build-context", f"perception={source}",
                     *args("perception", ("TORCH_VERSION", "SAM3_SHA", "CGN_SHA"))]
        yield f"rlebench-task01-{level.lower()}-agent:dev", context / "Dockerfile", context, flags
        return
    if family == "task02":
        context = base / "image"
        yield "rlebench-task02-agent:dev", context / "Dockerfile", context, []
        return
    if family == "task03":
        for suffix in ("", "-pocket", "-hidden-com"):
            context = base / f"image{suffix}"
            yield f"rlebench-task03{suffix}-agent:dev", context / "Dockerfile", context, []
        return
    flags = []
    if family == "task04":
        flags = args("motiontrack", ("TORCH_VER", "TORCH_INDEX", "MUJOCO_VER", "MJWARP_VER", "WARP_VER",
                                     "ONNX_VER", "ONNXRUNTIME_VER", "ONNXSCRIPT_VER", "NUMPY_VER"))
        base /= "_template"
    variants = ("rgb-only", "rgb-depth", "rgb-depth-model-training", "method-agnostic") if family == "task06" else ("",)
    for variant in variants:
        name = family + ("-" + variant if variant else "")
        agent = base / variant / "environment"
        verifier = base / variant / "tests"
        yield f"rlebench-{name}-agent:dev", agent / "Dockerfile", root if family == "task04" else agent, flags
        yield f"rlebench-{name}-verifier:dev", verifier / "Dockerfile", verifier if family == "task07" else root, flags


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path)
    parser.add_argument("--catalog", action="store_true")
    parser.add_argument("--task", choices=("task01", "task02", "task03", "task04", "task06", "task07", "task08"))
    parser.add_argument("--level", choices=("L1", "L2", "L3"), help="task01 image level (default L1)")
    parser.add_argument("--build", action="store_true")
    parser.add_argument("--refresh-digests", action="store_true",
                        help="upgrade an existing preparation lock without regenerating tasks or images")
    args = parser.parse_args()
    if sys.version_info < (3, 11):
        parser.error("Python 3.11+ is required by the upstream task generators")
    if args.level and args.task != "task01":
        parser.error("--level applies only to task01")
    if args.refresh_digests and (args.catalog or args.task or args.build):
        parser.error("--refresh-digests cannot be combined with generation or build options")
    if not args.catalog and not args.task and not args.refresh_digests:
        parser.error("choose --catalog and/or --task, or --refresh-digests")
    if args.build and not args.task:
        parser.error("--build requires --task")
    root = checked_root({"benchmark": {"path": str(args.checkout)}})
    if args.refresh_digests:
        catalog(root)
        record_preparation(root, refresh=True)
        return
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}

    def run(argv):
        subprocess.run(argv, cwd=root, env=env, check=True)

    build = ["docker", "build", *shlex.split(os.environ.get("ORBIT_RLE_BUILD_ARGS", "")),
             "--label", "orbit.task=embodied-harness-benchmarks"]
    retries = int(os.environ.get("ORBIT_RLE_APT_RETRIES", "0"))
    if not 0 <= retries <= 10:
        parser.error("ORBIT_RLE_APT_RETRIES must be between 0 and 10")

    index = os.environ.get("ORBIT_RLE_PIP_INDEX_URL", "")
    if index:
        parsed = urlsplit(index)
        if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            parser.error("ORBIT_RLE_PIP_INDEX_URL must be a public HTTP(S) index without credentials or query parameters")

    def dockerfile(tag, source):
        if not retries and not index:
            return source
        text = source.read_text()
        if retries:
            text = text.replace("apt-get update", f"apt-get -o Acquire::Retries={retries} update")
            text = text.replace("apt-get install", f"apt-get -o Acquire::Retries={retries} install")
        if index:
            text = text.replace("pip install --no-cache-dir", f"pip install --index-url {shlex.quote(index)} --no-cache-dir")
        destination = root / "orbit-build" / f"{tag.split(':')[0]}.Dockerfile"
        destination.parent.mkdir(mode=0o700, exist_ok=True)
        destination.write_text(text)
        return destination

    if args.catalog:
        for family, generator in GENERATORS.items():
            run([sys.executable, str(root / "tasks" / family / generator), "--emit-all"])
        catalog(root)
    if args.task:
        task = args.task
        if task in GENERATORS:
            if not args.catalog:
                run([sys.executable, str(root / "tasks" / task / GENERATORS[task]), "--emit-all"])
            if task == "task04" and args.build:
                run(["bash", "sim/motiontrack/motiontrack.sh", "motion"])
        else:
            run([sys.executable, str(root / "tasks" / task / "build_assets.py")])
        if args.build:
            path = root / "orbit-images.json"
            lock = json.loads(path.read_text()) if path.exists() else {"revision": REVISION, "images": {}}
            if lock["revision"] != REVISION:
                raise ValueError("existing image map has a different upstream revision")
            digest = prepared_digest(root, task)
            for tag, source, context, flags in build_targets(root, task, args.level or "L1"):
                recipe = dockerfile(tag, source)
                with NamedTemporaryFile() as iid:
                    run([*build, *flags, "-f", str(recipe), "--iidfile", iid.name, "-t", "orbit-" + tag, str(context)])
                    lock["images"][tag] = Path(iid.name).read_text().strip()
                lock.setdefault("inputs", {})[tag] = digest
                lock.setdefault("dockerfiles", {})[tag] = hashlib.sha256(recipe.read_bytes()).hexdigest()
                lock.setdefault("downloadRetries", {})[tag] = retries
                lock.setdefault("packageIndex", {})[tag] = index or "https://pypi.org/simple"
            if digest != prepared_digest(root, task):
                raise ValueError("Prepared inputs changed during the build")
            path.write_text(json.dumps(lock, indent=2) + "\n")
    catalog(root)
    record_preparation(root)


if __name__ == "__main__":
    main()
