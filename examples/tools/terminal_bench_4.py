"""Download or validate the published Terminal-Bench 4.1.1 export with Harbor."""

import argparse
import asyncio
import hashlib
import json
import re
import subprocess
import tempfile
from pathlib import Path

REF = "terminal-bench/terminal-bench@6"
RELEASE = "bdba8bc617c2c6564db8745ace4339142e1a2c72d134ac7573d806be98980aa6"
CONFIG = "official-config.yaml"
CONFIG_HASH = "af6703189ee3bfd055f09f4f55e588272a066bc51e0f7a1f9dd9b911791ee888"
# Also bind names to digests for offline exports. The Hub release hash is not a file hash.
TASKS_HASH = "5f8cbfbba7bf0547d2937f18b6f746679cccf17cb4bf4a0ed7759f3ecfb178f2"


def check_names(tasks):
    pairs = "\n".join(sorted(f"{name}:{digest}" for name, digest in tasks.items()))
    if len(tasks) != 66 or hashlib.sha256(pairs.encode()).hexdigest() != TASKS_HASH:
        raise ValueError("Expected the 66 original Terminal-Bench 4.1.1 task names and digests")


def regular_files(root):
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Expected a regular Hub export directory")
    files = set()
    for path in root.rglob("*"):
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise ValueError(f"Unexpected link or special file in Hub export: {path}")
        if path.is_file():
            files.add(path)
    return files


def check(root, packager=None):
    if packager is None:
        from harbor.publisher.packager import Packager as packager
    if root.is_symlink():
        raise ValueError("Expected a regular Hub export directory")
    root = root.resolve()
    files = regular_files(root)
    config = root / CONFIG
    if config not in files or packager.compute_file_hash(config) != CONFIG_HASH:
        raise ValueError(f"Missing or changed {CONFIG} for {REF}")
    files.remove(config)
    tasks = {}
    for directory in sorted(root.iterdir()):
        if directory == config:
            continue
        if not directory.is_dir() or not (directory / "task.toml").is_file():
            raise ValueError(f"Unexpected entry in Hub export: {directory.name}")
        digest, included = packager.compute_content_hash(directory)
        tasks[directory.name] = digest
        files.difference_update(included)
    if files:
        raise ValueError(f"Unexpected file outside the pinned task contents: {min(files)}")
    check_names(tasks)
    print(f"Checked {REF}: {len(tasks)} task digests and {CONFIG}.")
    return set(tasks)


def check_partial(root, expected, packager):
    # Harbor skips existing task directories, even after a process died mid-extraction.
    # Keep incomplete data outside the export and reuse the intact task packages.
    quarantined = None
    for item in root.iterdir():
        if item.name == CONFIG:
            complete = item.is_file() and packager.compute_file_hash(item) == CONFIG_HASH
        elif item.name in expected and item.is_dir():
            files = regular_files(item)
            digest, included = packager.compute_content_hash(item)
            complete = digest == expected[item.name] and files == set(included)
        elif (re.fullmatch(r"\.harbor-transfer-[a-z0-9_]{8}", item.name)
              and not item.is_symlink() and item.is_file()):
            # A hard stop can leave the SDK's temporary official-config file here.
            complete = False
        else:
            raise ValueError(f"Unexpected partial export entry: {item.name}")
        if not complete:
            if not root.name.endswith(".partial"):
                raise ValueError(f"Refusing to change existing export: {item}")
            if quarantined is None:
                quarantined = Path(tempfile.mkdtemp(prefix=f"{root.name}.incomplete-", dir=root.parent))
                print(f"Keeping incomplete files in {quarantined}", flush=True)
            item.rename(quarantined / item.name)


async def download(root):
    from harbor.publisher.packager import Packager
    from harbor.registry.client.package import PackageDatasetClient

    root.mkdir(exist_ok=True, mode=0o700)
    regular_files(root)
    root = root.resolve()
    client = PackageDatasetClient()
    metadata = await client.get_dataset_metadata(REF)
    if metadata.dataset_version_content_hash != RELEASE or len(metadata.task_ids) != 66:
        raise ValueError(f"Unexpected Hub release for {REF}")
    if [(f.path, f.content_hash) for f in metadata.files] != [(CONFIG, CONFIG_HASH)]:
        raise ValueError(f"Unexpected Hub configuration for {REF}")
    expected = {t.name: t.ref.removeprefix("sha256:") for t in metadata.task_ids}
    check_names(expected)
    check_partial(root, expected, Packager)
    # Pin the actual transfer too. No mutable alias is resolved between checks.
    await client.download_dataset(
        f"{metadata.name}@sha256:{RELEASE}", output_dir=root, export=True,
        on_task_download_complete=lambda task, _: print(f"Fetched {task.name}", flush=True),
    )


def task_images(directory):
    import tomllib
    import yaml

    task = tomllib.loads((directory / "task.toml").read_text())
    images = [task["environment"]["docker_image"], task["verifier"]["environment"]["docker_image"]]
    for path in directory.glob("*/docker-compose.y*ml"):
        services = yaml.safe_load(path.read_text())["services"]
        images.extend(spec["image"] for spec in services.values() if "image" in spec)
    if any(not re.fullmatch(r"[\w./-]+:[\w.-]+@sha256:[a-f0-9]{64}", ref) for ref in images):
        raise ValueError(f"Unexpected image in {directory.name}")
    return sorted(set(images))


def inventory(root, tasks, out, plan):
    available = check(root)
    ids = json.loads(tasks.read_text())
    if not isinstance(ids, list) or not ids or not all(isinstance(t, str) and t in available for t in ids) or len(set(ids)) != len(ids):
        raise ValueError("Expected a nonempty JSON array of unique task IDs from the pinned release")
    required = {name: task_images(root / name) for name in ids}
    out.mkdir(parents=True, exist_ok=False)
    (out / "required-images.json").write_text(json.dumps(required, indent=2) + "\n")
    if plan:
        return 0
    result = subprocess.run(
        ["docker", "image", "ls", "--digests", "--no-trunc", "--format", "{{.Repository}}@{{.Digest}}"],
        check=True, capture_output=True, text=True, timeout=120,
    )
    cached = set(result.stdout.splitlines())
    missing = {}
    for name, images in required.items():
        absent = [ref for ref in images if re.sub(r":[\w.-]+@", "@", ref) not in cached]
        if absent:
            missing[name] = absent
    (out / "missing-images.json").write_text(json.dumps(missing, indent=2) + "\n")
    print(f"{len(required)-len(missing)}/{len(required)} tasks have all declared images cached.")
    return 2 if missing else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    cmds = parser.add_subparsers(dest="operation", required=True)
    for command in ("download", "check"):
        sub = cmds.add_parser(command)
        sub.add_argument("root", type=Path)
        sub.add_argument("revision")
        sub.add_argument("sha256")
    images = cmds.add_parser("images", help="Check selected environment, verifier and service images")
    images.add_argument("root", type=Path)
    images.add_argument("--tasks", type=Path, required=True)
    images.add_argument("--out", type=Path, required=True)
    images.add_argument("--plan", action="store_true", help="Only write requirements")
    args = parser.parse_args()
    root = args.root.absolute()
    if args.operation == "images":
        return inventory(root, args.tasks, args.out, args.plan)
    if args.revision != "6" or args.sha256 != RELEASE:
        parser.error("Unknown Terminal-Bench Hub release")
    if args.operation == "download":
        asyncio.run(download(root))
    else:
        check(root)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
