#!/usr/bin/env python3
"""RLE-Bench metadata and failure semantics on Orbit's existing Harbor adapter."""

import copy
from collections import Counter
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sdk"))
from orbit_bench import invalid, main, pinned

REVISION = "c6bf572283b5453c0ee76eaa3054f23d691e433d"
COUNTS = dict(zip((f"task{i:02}" for i in range(1, 10)), (15, 15, 5, 5, 4, 4, 1, 1, 1)))
UNSUPPORTED = {
    "task09": "Native trim.py runs with the verifier UID and can modify verifier code and reward files; trusted submission isolation is unavailable",
}
TAXONOMY = {
    "domains": ["robotics"],
    "taskTypes": ["implementation", "experimentation", "optimization"],
    "targets": ["planning", "tool-use", "control", "robustness"],
    "modalities": ["text", "image", "structured-data"],
    "interfaces": ["file-edit", "terminal"],
    "platforms": ["simulation"],
    "world": ["controlled"],
    "feedback": ["step"],
    "scoringEvidence": ["artifact", "trajectory"],
    "scoringMethods": ["execution-test", "rule-check"],
}


def checked_root(req):
    root = Path(req["benchmark"]["path"]).resolve()
    revision = subprocess.run(
        ["git", "-C", str(root), "rev-parse", "HEAD"],
        capture_output=True, text=True, check=True, timeout=10,
    ).stdout.strip()
    if revision != REVISION:
        raise ValueError(f"RLE-Bench requires upstream revision {REVISION}; got {revision}")
    if subprocess.run(["git", "-C", str(root), "diff", "--quiet", "HEAD", "--"],
                      timeout=10).returncode:
        raise ValueError("RLE-Bench tracked source differs from the pinned revision")
    return root


def catalog(root):
    paths = sorted((root / "tasks").rglob("task.toml"))
    paths = [p for p in paths if re.fullmatch(r"task0[1-9]", p.relative_to(root / "tasks").parts[0])]
    actual = Counter(p.relative_to(root / "tasks").parts[0] for p in paths)
    if actual != COUNTS:
        raise ValueError("RLE-Bench catalog is incomplete; run prepare.py CHECKOUT --catalog "
                         f"with Python 3.11+ (expected {COUNTS}, found {dict(actual)})")
    counts = Counter(p.parent.name for p in paths)
    return {
        p.parent.relative_to(root / "tasks").as_posix():
        p.parent.relative_to(root / "tasks").as_posix() if counts[p.parent.name] > 1 else p.parent.name
        for p in paths
    }


def prepared_files(root, family=None):
    tasks = root / "tasks"
    for task in sorted(tasks.rglob("task.toml")):
        task_family = task.relative_to(tasks).parts[0]
        if task_family not in COUNTS or (family is not None and task_family != family):
            continue
        for path in sorted(task.parent.rglob("*")):
            if "__pycache__" in path.parts or path.suffix == ".pyc":
                continue
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode):
                raise ValueError(f"prepared task contains a symlink: {path}")
            if stat.S_ISREG(info.st_mode):
                yield (task_family, path.relative_to(root).as_posix(), info)


def prepared_snapshot(files):
    # ctime detects same-size writes even when mtime was restored. Inode/device detect replacement.
    digest = hashlib.sha256()
    for family, relative, info in files:
        row = [family, relative, info.st_dev, info.st_ino, info.st_mode,
               info.st_size, info.st_mtime_ns, info.st_ctime_ns]
        digest.update(json.dumps(row).encode() + b"\n")
    return digest.hexdigest()


def prepared_hashes(root, files):
    digest = hashlib.sha256()
    families = {}
    for family, relative, _ in files:
        if family not in families:
            families[family] = hashlib.sha256()
        family_digest = families[family]
        key = relative.encode() + b"\0"
        digest.update(key)
        family_digest.update(key)
        with (root / relative).open("rb") as source:
            while chunk := source.read(1024 * 1024):
                digest.update(chunk)
                family_digest.update(chunk)
        digest.update(b"\0")
        family_digest.update(b"\0")
    return digest.hexdigest(), {family: sha.hexdigest() for family, sha in families.items()}


def prepared_digest(root, family=None):
    return prepared_hashes(root, prepared_files(root, family))[0]


def prepared_cache_key(snapshot, digest, families):
    return hashlib.sha256(json.dumps([snapshot, digest, families], sort_keys=True).encode()).hexdigest()


def preparation_lock(root):
    files = list(prepared_files(root))
    snapshot = prepared_snapshot(files)
    digest, families = prepared_hashes(root, files)
    if snapshot != prepared_snapshot(prepared_files(root)):
        raise ValueError("prepared RLE task files changed during hashing; retry preparation")
    return {"revision": REVISION, "digest": digest, "families": families,
            "cacheKey": prepared_cache_key(snapshot, digest, families)}


def check_prepared(root):
    path = root / "orbit-catalog.json"
    if not path.is_file():
        raise ValueError("missing preparation digest; run prepare.py CHECKOUT --catalog")
    lock = json.loads(path.read_text())
    message = "prepared RLE task files changed; regenerate and rebuild with prepare.py"
    if lock.get("revision") != REVISION:
        raise ValueError(message)

    files = list(prepared_files(root))
    snapshot = prepared_snapshot(files)
    families = lock.get("families")
    if (isinstance(families, dict) and set(families) == {family for family, _, _ in files}
            and lock.get("cacheKey") == prepared_cache_key(snapshot, lock.get("digest"), families)):
        return families

    digest, families = prepared_hashes(root, files)
    if lock.get("digest") != digest or snapshot != prepared_snapshot(prepared_files(root)):
        raise ValueError(message)
    return families


def pinned_config(req, source, family_digests):
    if sys.version_info >= (3, 11):
        import tomllib
    else:
        import tomli as tomllib

    raw = (source / "task.toml").read_text()
    task = tomllib.loads(raw)
    phases = [task["environment"], task["verifier"].get("environment", {})]
    if any((source / "environment" / f).exists() for f in ("docker-compose.yaml", "docker-compose.yml", "compose.yaml", "compose.yml")):
        raise ValueError("RLE-Bench requires pinned main and verifier images without sidecars")
    images = [phase.get("docker_image") for phase in phases]
    if not all(images):
        raise ValueError("RLE-Bench requires both prepared images")
    replacements = pin_images(req, images, family_digests)
    updated = re.sub(r'(?m)^(\s*docker_image\s*=\s*)"([^"]+)"',
                     lambda m: m[1] + json.dumps(replacements[m[2]]), raw)
    parsed = tomllib.loads(updated)
    for phase in phases:
        phase["docker_image"] = replacements[phase["docker_image"]]
    if parsed != task:
        raise ValueError("could not pin both Harbor environments")
    return updated


def _matches_task(source, target, config):
    """Recheck the entire staged tree before retrying an unsubmitted solve."""
    def matches(src, dst):
        original, staged = src.lstat(), dst.lstat()
        if original.st_mode != staged.st_mode:
            return False
        if stat.S_ISDIR(original.st_mode):
            names = {p.name for p in src.iterdir() if p.name != "__pycache__" and not p.name.endswith(".pyc")}
            return (names == {p.name for p in dst.iterdir()}
                    and all(matches(src / name, dst / name) for name in names))
        if not stat.S_ISREG(original.st_mode) or staged.st_nlink != 1:
            return False
        if src == source / "task.toml":
            return staged.st_size == len(config) and dst.read_bytes() == config
        if original.st_size != staged.st_size:
            return False
        with src.open("rb") as left, dst.open("rb") as right:
            while chunk := left.read(1024 * 1024):
                if right.read(len(chunk)) != chunk:
                    return False
            return not right.read(1)

    return matches(source, target)


def stage_pinned_task(req, source, family_digests):
    """Publish the private copy only after Harbor's two image references are pinned."""
    updated = pinned_config(req, source, family_digests).encode()
    staging = Path(req["trial"]["staging"])
    parent = staging / "pinned"
    parents = {}
    for path in (staging, parent):
        path.mkdir(parents=True, mode=0o700, exist_ok=True)
        parents[path] = path.lstat()
        if not stat.S_ISDIR(parents[path].st_mode):
            raise ValueError("RLE-Bench staging must use real directories")

    def unchanged():
        try:
            return all(os.path.samestat(saved, path.lstat()) for path, saved in parents.items())
        except FileNotFoundError:
            return False

    target = parent / source.name
    if target.is_symlink() or target.exists():
        parents[target] = target.lstat()
        if not _matches_task(source, target, updated) or not unchanged():
            raise ValueError("RLE-Bench staged task differs from the pinned input")
        return target

    def copy_file(src, dst):
        if Path(src) != source / "task.toml":
            return shutil.copy2(src, dst)
        with open(dst, "xb") as stream:
            stream.write(updated)
        shutil.copystat(src, dst)

    private = Path(tempfile.mkdtemp(prefix=".preparing-", dir=parent))
    parents[private] = private.lstat()
    try:
        # Only the fresh mkdtemp directory accepts writes. A prior task stays read-only.
        shutil.copytree(source, private, dirs_exist_ok=True, copy_function=copy_file,
                        ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        if not unchanged() or target.is_symlink() or target.exists():
            raise ValueError("RLE-Bench staging changed during preparation")
        private.rename(target)
        return target
    except BaseException:
        if unchanged():
            shutil.rmtree(private)
        raise


def delegate(req):
    forwarded = copy.deepcopy(req)
    cfg = forwarded["benchmark"].get("config", {})
    runtime = {k: cfg[k] for k in ("runtime", "harborPython", "harborVersion") if k in cfg}
    if runtime.get("runtime") != "official" or not Path(runtime.get("harborPython", "")).is_absolute():
        raise ValueError("Register with runtime=official and an absolute harborPython path")
    unknown = set(cfg) - {"orbit", "imageMap"} - set(runtime)
    if unknown:
        raise ValueError(f"unknown RLE-Bench configuration: {sorted(unknown)}")
    executable = cfg.get("orbit") or shutil.which("orbit")
    if not executable:
        raise ValueError("orbit is not on PATH; register with -c orbit=/absolute/path/to/orbit")
    forwarded["benchmark"]["config"] = runtime
    if req["op"] != "score":
        root = checked_root(req)
        mapping = catalog(root)
        family_digests = check_prepared(root)
        if "trial" in forwarded and forwarded["trial"]:
            task = forwarded["trial"]["task"]
            if task not in mapping:
                raise ValueError(f"unknown RLE-Bench task: {task}")
            forwarded["trial"]["task"] = mapping[task]
            if req["op"] == "solve":
                target = stage_pinned_task(req, root / "tasks" / task, family_digests)
                forwarded["benchmark"]["path"] = str(target)
                forwarded["trial"]["task"] = target.name
    result = subprocess.run(
        [executable, "__adapter", "harbor", req["op"]],
        input=json.dumps(forwarded), capture_output=True, text=True, timeout=100,
    )
    if result.returncode:
        raise ValueError(f"Orbit Harbor planning failed: {result.stderr.strip()[:2000]}")
    reply = json.loads(result.stdout)
    if req["op"] == "tasks":
        reverse = {short: path for path, short in mapping.items()}
        for row in reply["tasks"]:
            if row["supported"] and reverse[row["id"]] not in UNSUPPORTED:
                try:
                    pinned_config(req, root / "tasks" / reverse[row["id"]], family_digests)
                except (KeyError, ValueError, OSError) as exc:
                    row.update(supported=False, reason=f"RLE-Bench image preparation: {exc}")
    return reply


def tasks(req):
    reply = delegate(req)
    reverse = {v: k for k, v in catalog(Path(req["benchmark"]["path"])).items()}
    content = reply.get("contentFiles", {})
    if "tasks" in content:
        content["tasks"] = {reverse[key]: path for key, path in content["tasks"].items()}
    for task in reply["tasks"]:
        task["id"] = reverse[task["id"]]
        if task["id"] in UNSUPPORTED:
            task["supported"] = False
            task["reason"] = UNSUPPORTED[task["id"]]
        task["tags"].update({"domain": "embodied", "suite": task["id"].split("/")[0],
                             "profile": "embodied-program", "evaluation": "coding-agent-harness"})
        task["taxonomy"] = TAXONOMY
        if task["id"] != "task08":
            task["tags"]["oracle"] = "partial"
    # Harbor's official rule is Harbor's; RLE-Bench declares none of its own.
    reply.pop("official", None)
    reply["metrics"] = [{"name": "score", "label": "Native reward",
                          "description": "Official verifier reward; 1 is the maximum"}]
    base = reply.get("capabilities", {})
    reply["capabilities"] = {
        **base,
        "identity": {"id": "rle-bench", "name": "RLE-Bench"},
        "taxonomy": TAXONOMY,
        "methods": ["cli", "empty", "oracle"], "scoreKind": "scalar", "rescore": "none",
        "calibration": {"oracle": {"min": 0.64, "max": 1}},
        "conditions": {
            **base.get("conditions", {}),
            "Upstream": REVISION,
            "Target": "Coding Agent and harness developing robotics artifacts",
            "Catalog": "All 51 native tasks remain visible; unsupported Harbor settings and unsafe native graders fail closed",
            "Scoring": "Original isolated verifier and complete task budgets",
            "Oracle calibration": "task08 >= 0.64 from upstream test_base_design_golden.py; other tasks skip automatic oracle calibration",
            "Network": "Harbor enforces task network policy",
        },
    }
    return reply


def pin_images(req, names, family_digests):
    cfg = req["benchmark"].get("config", {})
    path = Path(cfg.get("imageMap") or Path(req["benchmark"]["path"]) / "orbit-images.json")
    lock = json.loads(path.read_text())
    if lock.get("revision") != REVISION:
        raise ValueError("image map must belong to the pinned RLE-Bench revision")
    images = lock["images"]
    replacements = {}
    for original in names:
        match = re.match(r"rlebench-(task0[1-9])-", original)
        if match:
            family = match[1]
            expected = lock.get("inputs", {}).get(original)
            if not expected:
                raise ValueError(f"image map lacks build input digest for {original}")
            if expected != family_digests.get(family):
                raise ValueError(f"image build inputs changed for {original}; rebuild it")
        resolved = images.get(original, original)
        if not pinned(resolved):
            raise ValueError(f"missing immutable image for {original}; run prepare.py --build")
        replacements[original] = resolved
    return replacements


def solve(req):
    if req["trial"]["task"] in UNSUPPORTED:
        raise ValueError(UNSUPPORTED[req["trial"]["task"]])
    reply = delegate(req)
    reply["spec"].setdefault("env", {})["PYTHONDONTWRITEBYTECODE"] = "1"
    return reply


def verify(req):
    if req["trial"]["task"] in UNSUPPORTED:
        raise ValueError(UNSUPPORTED[req["trial"]["task"]])
    raise ValueError("Harbor verifies within the solve Run")


def rejected_task08_submission(req, reward, verifier_dir):
    if req.get("trial", {}).get("task") != "task08":
        return None
    if (set(reward) != {"reward", "scoring_error"}
            or type(reward["reward"]) not in (int, float) or reward["reward"] != 0
            or type(reward["scoring_error"]) not in (int, float) or reward["scoring_error"] != 1):
        return None
    try:
        log = (verifier_dir / "test-stdout.txt").read_text(errors="replace")[-65536:]
    except OSError:
        return None
    if not re.search(r'File "/tests/score_task.py", line \d+, in _stage_submission', log):
        return None
    root = Path(req["solve"]["output"])
    artifacts = root / "harbor" / req["trial"]["id"] / "artifacts/logs/artifacts"
    for name, limit in (("robot.xml", 4194304), ("controller.py", 1048576)):
        try:
            info = (artifacts / name).lstat()
        except OSError:
            continue
        invalid_file = f"ValueError: invalid submitted file: {name}" in log
        exceeded = f"ValueError: submitted file exceeds size limit: {name}" in log
        if stat.S_ISREG(info.st_mode) and info.st_size > limit and (invalid_file or exceeded):
            return f"Native staging rejected {name}: saved submission exceeds {limit} bytes"
        if not stat.S_ISREG(info.st_mode) and invalid_file:
            return f"Native staging rejected {name}: saved submission is not a regular file"
        if stat.S_ISLNK(info.st_mode) and re.search(
            rf"OSError: \[Errno 40\] Too many levels of symbolic links: ['\"]/logs/artifacts/{re.escape(name)}['\"]", log
        ):
            return f"Native staging rejected {name}: saved submission is a symbolic link"
        if stat.S_ISDIR(info.st_mode) and "os.fdopen(" in log and re.search(
            r"IsADirectoryError: \[Errno 21\] Is a directory: \d+", log
        ):
            return f"Native staging rejected {name}: saved submission is a directory"
    return None


def report_items(path):
    """The stages and checkpoints of the native report as rubric rows; nothing when a task has none."""
    try:
        report = json.loads(path.read_text())
    except (OSError, ValueError):
        return []
    if not isinstance(report, dict):
        return []
    failed = report.get("gate_failed") if isinstance(report.get("gate_failed"), list) else []
    items = []
    for kind, key in (("stage", "stages"), ("checkpoint", "checkpoints")):
        rows = report.get(key)
        for name, value in rows.items() if isinstance(rows, dict) else []:
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
                continue
            item = {"criterion": str(name), "type": kind, "score": value, "maxScore": 1}
            if name in failed:
                item["reasoning"] = "Gate failed: the native scorer caps the reward when this check fails."
            items.append(item)
    return items[:500]


def score(req):
    if req.get("trial", {}).get("task") in UNSUPPORTED:
        return invalid("scorer_error", UNSUPPORTED[req["trial"]["task"]])
    reply = delegate(req)
    if reply.get("invalid"):
        return reply
    output = Path(req["solve"]["output"])
    reward_file = output / "harbor" / req["trial"]["id"] / "verifier/reward.json"
    try:
        reward = json.loads(reward_file.read_text())
    except (OSError, ValueError):
        return invalid("scorer_error", "Native RLE-Bench verifier wrote no readable reward.json",
                       review=reply.get("review"))
    if not isinstance(reward, dict):
        return invalid("scorer_error", "Native RLE-Bench reward is not an object")
    if reply.get("score") != reward.get("reward"):
        return invalid("scorer_error", "RLE-Bench reward disagrees with Harbor", review=reply.get("review"))
    rejection = rejected_task08_submission(req, reward, reward_file.parent)
    if rejection:
        return {"score": 0, "maxScore": 1, "invalid": False, "issues": [rejection],
                "review": reply.get("review", {"files": [], "items": [], "details": {}})}
    for marker in ("scoring_error", "harness_crash", "infra_error", "grader_error"):
        value = reward.get(marker, 0)
        if value != 0:
            return invalid("scorer_error", f"Native RLE-Bench verifier reported {marker}={value}",
                           review=reply.get("review"))
    value = reward.get("reward")
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not 0 <= value <= 1:
        return invalid("scorer_error", "Native RLE-Bench reward must be finite and between 0 and 1")
    reply.pop("metrics", None)
    review = reply.setdefault("review", {"files": [], "items": [], "details": {}})
    review.setdefault("details", {}).update({"upstream revision": REVISION,
                                             "evaluation target": "coding-agent harness"})
    for file in review.get("files", []):
        file.setdefault("kind", "json" if file["path"].endswith(".json") else "text")
    review["items"] = report_items(reward_file.parent / "report.json")
    media = reward_file.parent / "media"
    for path in sorted(media.rglob("*")) if media.is_dir() else []:
        if path.is_file() and not path.is_symlink() and path.suffix.lower() in (".png", ".jpg", ".jpeg"):
            review["files"].append({"label": path.name, "phase": "solve", "kind": "image",
                                     "path": path.relative_to(output).as_posix()})
            if sum(file.get("kind") == "image" for file in review["files"]) >= 6:
                break
    return reply


if __name__ == "__main__":
    sys.exit(main(tasks, solve, verify, score))
