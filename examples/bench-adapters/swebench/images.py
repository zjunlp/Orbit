"""List the official images for a Verified task selection and freeze a complete local map."""

import argparse
import json
from pathlib import Path
import subprocess
import tempfile

import adapter
from native_parity import read_rows
from prepare import OFFICIAL_PREFIX, check_local_images, install, official_repository, verified_rows


def required_images(data, tasks):
    if data.is_dir() or data.suffix == ".parquet":
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "verified.json"
            verified_rows(data, target)
            rows = read_rows(target)
    else:
        rows = read_rows(data)
    release = adapter.RELEASE["datasets"]["Verified-test"]
    if len(rows) != release["rows"] or adapter.canonical_dataset_digest(rows) != release["canonicalSha256"]:
        raise ValueError("Expected the complete pinned Verified split")
    selection = tasks.read_text().strip()
    ids = json.loads(selection) if selection.startswith("[") else selection.splitlines()
    if not ids or any(not isinstance(task, str) for task in ids) or len(ids) != len(set(ids)):
        raise ValueError("Select each instance exactly once")
    if set(ids) - {row["instance_id"] for row in rows}:
        raise ValueError("Selected instance is not in the pinned Verified split")
    return {task: official_repository(task) + ":latest" for task in ids}


def local_images(required):
    result = subprocess.run(
        ["docker", "image", "ls", "--no-trunc", "--digests", "--filter",
         f"reference={OFFICIAL_PREFIX}*:latest", "--format", "{{json .}}"],
        check=True, text=True, stdout=subprocess.PIPE, timeout=120,
    )
    local = {}
    for line in result.stdout.splitlines():
        row = json.loads(line)
        name = row["Repository"] + ":" + row["Tag"]
        if row["Tag"] == "latest" and adapter.pinned(row["ID"]):
            digest = row.get("Digest")
            local[name] = row["Repository"] + "@" + digest if adapter.pinned(digest) else row["ID"]
    found = {task: local[tag] for task, tag in required.items() if tag in local}
    check_local_images(found)
    return found


def write(path, data):
    install(path, (json.dumps(data, indent=2) + "\n").encode())


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, required=True, help="Verified Parquet, pull directory, JSON or JSONL")
    parser.add_argument("--tasks", type=Path, required=True, help="JSON array of IDs or one ID per line")
    parser.add_argument("--out", type=Path, required=True, help="New output directory outside the checkout")
    parser.add_argument("--plan", action="store_true", help="List requirements without contacting Docker")
    args = parser.parse_args(argv)
    required = required_images(args.data, args.tasks)
    args.out.mkdir(parents=True, exist_ok=False)
    write(args.out / "required-images.json", required)
    if args.plan:
        print(f"{len(required)} official image tags required. No image availability check requested.")
        return 0
    found = local_images(required)
    missing = {task: tag for task, tag in required.items() if task not in found}
    write(args.out / "missing-images.json", missing)
    print(f"{len(found)}/{len(required)} local images available. Missing tags: {len(missing)}.")
    if missing:
        return 2
    write(args.out / "instance-images.json", found)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
