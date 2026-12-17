"""Materialize the pinned Verified release once, outside per-trial adapter calls."""

import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

import adapter

OFFICIAL_PREFIX = "swebench/sweb.eval.x86_64."


def official_repository(task):
    return OFFICIAL_PREFIX + task.lower().replace("__", "_1776_")


def checked_bytes(path, expected):
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f"SHA-256 mismatch for {path.name}")
    return data


def install(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent) as tmp:
        tmp.write(data)
        tmp.flush()
        try:
            os.link(tmp.name, path)
        except FileExistsError:
            if path.is_symlink() or path.read_bytes() != data:
                raise ValueError(f"Prepared file differs: {path}. Choose a fresh preparation directory.")


def harness(archive, root, deps):
    release = adapter.RELEASE
    raw = checked_bytes(archive, release["archiveSha256"])
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as source:
        for name, expected in release["files"].items():
            member = source.getmember(f"SWE-bench-{release['revision']}/{name}")
            if not member.isfile():
                raise ValueError(f"Expected a regular source file: {name}")
            data = source.extractfile(member).read()
            if hashlib.sha256(data).hexdigest() != expected:
                raise ValueError(f"Unexpected SWE-bench source: {name}")
            if name.startswith("swebench/harness/"):
                checked_bytes(deps / name, expected)
            install(root / name, data)


def verified_rows(data, target):
    release = adapter.RELEASE["datasets"]["Verified-test"]
    parquet = data / release["file"] if data.is_dir() else data
    # A multi-resource pull stores the split below the resource ID.
    if data.is_dir() and not parquet.exists() and (data / "data" / release["file"]).is_file():
        parquet = data / "data" / release["file"]
    raw = checked_bytes(parquet, release["fileSha256"])
    if target.exists():
        checked_bytes(target, release["canonicalSha256"])
    else:
        try:
            import pyarrow.parquet as pq
        except ImportError as error:
            raise ValueError("Install pyarrow in the preparation host's python3 environment.") from error
        rows = pq.read_table(io.BytesIO(raw), use_threads=False).to_pylist()
        canonical = adapter.canonical_dataset(rows)
        if len(rows) != release["rows"] or hashlib.sha256(canonical).hexdigest() != release["canonicalSha256"]:
            raise ValueError("Expected the complete original SWE-bench Verified split")
        install(target, canonical)
    return parquet


def check_local_images(images):
    refs = list(dict.fromkeys(images.values()))
    for offset in range(0, len(refs), 32):
        batch = refs[offset:offset + 32]
        output = subprocess.run(
            ["docker", "image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", "--", *batch],
            check=True, text=True, stdout=subprocess.PIPE, timeout=120,
        )
        if output.stdout.splitlines() != ["linux/amd64"] * len(batch):
            raise ValueError("Each prepared instance image must be linux/amd64")


def prepare(archive, data, deps, image_map, ca, check, generated):
    if check not in ("local", "defer"):
        raise ValueError("checkImages must be local or defer")
    root = generated.parent / "data" / ("SWE-bench-" + adapter.RELEASE["revision"])
    target = root.parent / "verified-test.json"
    harness(archive, root, deps)
    parquet = verified_rows(data, target)
    release = adapter.RELEASE["datasets"]["Verified-test"]
    image_bytes = image_map.read_bytes()
    frozen_map = root.parent / f"images-{hashlib.sha256(image_bytes).hexdigest()}.json"
    install(frozen_map, image_bytes)
    config = {
        "variant": "Verified-test", "datasetRevision": release["revision"],
        "data": str(target), "dataSha256": release["canonicalSha256"],
        "sourceArchive": str(archive), "dataParquet": str(parquet),
        "harnessDeps": str(deps), "imageMap": str(frozen_map),
    }
    if ca != "off":
        bundle = Path(ca)
        if not bundle.is_absolute() or bundle.is_symlink() or not bundle.is_file() or bundle.stat().st_size > 1024 * 1024:
            raise ValueError("Use an absolute path to a regular public CA bundle up to 1 MiB")
        config.update(caBundle=ca, caBundleSha256=hashlib.sha256(bundle.read_bytes()).hexdigest())
    registration = {
        "name": "swebench-verified", "path": str(root), "config": config,
        "adapter": str(adapter.HERE / "adapter.py"), "resources": str(adapter.HERE / "resources.json"),
        "labels": {"identity": {"id": "swebench", "name": "SWE-bench",
                                "variant": "Verified-test", "version": adapter.RELEASE["revision"]}},
    }
    rows, _, images = adapter.inputs({"benchmark": registration})
    if not images or images.keys() - {row["instance_id"] for row in rows}:
        raise ValueError("imageMap must contain a nonempty subset of the pinned Verified instance IDs")
    for task, image in images.items():
        repository = image.partition("@")[0].partition(":")[0]
        host, _, path = repository.partition("/")
        if host in ("docker.io", "index.docker.io", "registry-1.docker.io"):
            repository = path
        if repository.startswith(OFFICIAL_PREFIX) and repository != official_repository(task):
            raise ValueError(f"Official image repository does not match Verified instance {task}")
    if check == "local":
        check_local_images(images)
    else:
        print("Image availability deferred. Check the instance images on the execution node before running.")
    generated.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=generated) as directory:
        path = Path(directory) / "registration.json"
        path.write_text(json.dumps(registration, indent=2) + "\n")
        os.replace(path, generated / "benchmark.json")
    print(f"Verified {len(rows)} pinned rows and {len(images)} immutable image mappings.")


if __name__ == "__main__":
    source, split, dependencies, instances, ca_bundle, check_images, output = sys.argv[1:]
    prepare(Path(source), Path(split), Path(dependencies), Path(instances), ca_bundle, check_images, Path(output))
