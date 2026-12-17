#!/usr/bin/env -S python3 -B
"""Official SWE-bench Lite and Verified evaluation in Orbit-owned instance containers."""

import hashlib
import json
from pathlib import Path
import shlex
import ssl
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sdk"))
from orbit_bench import invalid, main, pinned, valid
from orbit_bench.batch import mount
from orbit_bench.questions import checked_source, dataset

HERE = Path(__file__).resolve().parent
RELEASE = json.loads((HERE / "release.json").read_text())
EXECUTION_POLICY = (
    "Solve using only the supplied problem_statement and local repository. "
    "Do not retrieve or search online issues, pull requests, commits, patches, reference solutions or dataset answers, "
    "including links in the problem statement. "
    "Use network access only for model APIs, necessary environment dependencies and original tests, never to retrieve answers. "
    "Use a finite timeout for shell or network commands that may block."
)


def dataset_identity(req):
    cfg = req["benchmark"].get("config") or {}
    variant = cfg.get("variant", "Lite-test")
    if variant == "Lite-test":
        return {"variant": variant, "repository": "princeton-nlp/SWE-bench_Lite", "split": "test"}
    if variant != "Verified-test":
        raise ValueError("Supported variants are Lite-test and Verified-test")
    source = RELEASE["datasets"][variant]
    if cfg.get("datasetRevision", source["revision"]) != source["revision"]:
        raise ValueError("Verified-test requires the pinned official dataset revision")
    return {"variant": variant, "repository": source["repository"], "revision": source["revision"], "split": "test"}


def canonical_dataset(rows):
    canonical = json.dumps(sorted(rows, key=lambda row: row["instance_id"]), sort_keys=True,
                           ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    return canonical.encode("utf-8")


def canonical_dataset_digest(rows):
    return hashlib.sha256(canonical_dataset(rows)).hexdigest()


def certificate_bundle(req):
    cfg = req["benchmark"].get("config") or {}
    name, expected = cfg.get("caBundle"), cfg.get("caBundleSha256")
    if name is None and expected is None:
        return None
    if not name or not expected:
        raise ValueError("caBundle and caBundleSha256 must be configured together")
    path = Path(name)
    if not path.is_absolute() or not path.is_file() or path.is_symlink():
        raise ValueError("caBundle must be an absolute regular file")
    with path.open("rb") as stream:
        raw = stream.read(1024 * 1024 + 1)
    if len(raw) > 1024 * 1024 or b"PRIVATE KEY" in raw:
        raise ValueError("caBundle must contain only a CA certificate bundle up to 1 MiB")
    if hashlib.sha256(raw).hexdigest() != expected:
        raise ValueError("caBundle SHA-256 mismatch")
    try:
        ssl.create_default_context(cadata=raw.decode("ascii"))
    except (UnicodeError, ssl.SSLError) as exc:
        raise ValueError("caBundle must contain valid ASCII PEM certificates") from exc
    return raw


def changes_certificate(row):
    target = "requests/cacert.pem"
    for field in ("patch", "test_patch"):
        for line in row.get(field, "").splitlines():
            if line.startswith("diff --git "):
                names = shlex.split(line[len("diff --git "):])
            elif line.startswith(("--- ", "+++ ")):
                names = [line[4:].split("\t", 1)[0].strip('"')]
            elif line.startswith(("rename from ", "rename to ", "copy from ", "copy to ")):
                names = [line.split(" ", 2)[2].strip('"')]
            else:
                continue
            if any(name in (target, "a/" + target, "b/" + target) for name in names):
                return True
    return False


def inputs(req):
    checked_source(req, HERE)
    cfg = req["benchmark"].get("config") or {}
    identity = dataset_identity(req)
    certificate_bundle(req)
    default = "swebench-verified.json" if identity["variant"] == "Verified-test" else "swebench-lite.json"
    rows, digest = dataset(req, default)
    if len({r["instance_id"] for r in rows}) != len(rows):
        raise ValueError("Duplicate instance ids")
    if identity["variant"] == "Verified-test":
        source = RELEASE["datasets"]["Verified-test"]
        # Prepared JSON is already in the pinned canonical format. Legacy exports can differ in order.
        expected = source["canonicalSha256"]
        if len(rows) != source["rows"] or (digest != expected and canonical_dataset_digest(rows) != expected):
            raise ValueError("Verified-test requires all 500 original rows from the pinned dataset; select tasks in the job")
    images = json.loads(Path(cfg["imageMap"]).read_text()) if cfg.get("imageMap") else {}
    if not isinstance(images, dict) or any(not pinned(v) for v in images.values()):
        raise ValueError("imageMap must map instance ids to immutable, prepared official instance images")
    return rows, digest, images


def tasks(req):
    rows, digest, images = inputs(req)
    identity = dataset_identity(req)
    ca = certificate_bundle(req)
    descriptions = []
    for row in rows:
        reason = ("CA bundle overlay conflicts with this task's official certificate patch"
                  if ca is not None and row["repo"] == "psf/requests" and changes_certificate(row) else
                  None if row["instance_id"] in images else
                  "Install the official instance image and add its immutable id to imageMap")
        descriptions.append({"id": row["instance_id"], "title": row["instance_id"], "supported": reason is None,
            "reason": reason, "public": {"prompt": row["problem_statement"] + "\n\nBenchmark execution policy:\n" + EXECUTION_POLICY},
            "tags": {"repo": row["repo"]}})
    cfg = req["benchmark"].get("config") or {}
    root = Path(req["benchmark"]["path"])
    default = "swebench-verified.json" if identity["variant"] == "Verified-test" else "swebench-lite.json"
    files = [HERE / "adapter.py", HERE / "runtime.py", HERE / "release.json",
             root / "swebench", Path(cfg.get("data", root / default))]
    files.extend(Path(cfg[key]) for key in ("imageMap", "caBundle") if cfg.get(key))
    if cfg.get("harnessDeps"):
        files.append(Path(cfg["harnessDeps"]) / "swebench/harness")
    return {"contentFiles": {"shared": [str(p.absolute()) for p in files]},
        "official": {"name": "SWE-bench resolved rate", "metric": "score", "unit": "task", "errors": "exclude"},
        "tasks": descriptions,
        "capabilities": {"identity": {"id": "swebench", "name": "SWE-bench", "version": RELEASE["revision"], "variant": identity["variant"]},
            "candidateProtocol": "orbit.candidate/1", "candidateInputKind": "workspace", "methods": ["cli", "external", "oracle", "empty"], "scoreKind": "scalar", "rescore": "evidence",
            "conditions": {"Dataset": f"{identity['repository']} test; revision={identity.get('revision', 'user-prepared')}; SHA-256={digest}",
                "Scoring": "Official 3.0.15 test script, log parser and F2P/P2P resolved decision",
                "Isolation": "Fresh instance image; private test patch and reference; no Docker socket",
                "Input": "Original problem_statement and repository; no hints_text",
                "Workspace": "Tracked sources reset to base_commit; prepared untracked dependencies retained",
                "Submission": "Explicit model.patch, otherwise tracked Git diff against base_commit; stage new files",
                **({"CA bundle": "Certificate-only psf/requests trust update; TLS verification enabled; SHA-256="
                    + hashlib.sha256(ca).hexdigest()} if ca is not None else {})},
            "taxonomy": {"domains": ["software"], "taskTypes": ["repair"],
                "modalities": ["text"], "interfaces": ["terminal"], "scoringMethods": ["execution-test"]}}}


def stage(req, phase):
    rows, digest, images = inputs(req)
    task = req["trial"]["task"]
    row = next((r for r in rows if r["instance_id"] == task), None)
    if row is None or task not in images:
        raise ValueError("Unknown task or missing immutable instance image")
    f2p = json.loads(row["FAIL_TO_PASS"]) if isinstance(row["FAIL_TO_PASS"], str) else row["FAIL_TO_PASS"]
    if not f2p:
        raise ValueError("Scoring requires published FAIL_TO_PASS tests")
    ca = certificate_bundle(req) if row["repo"] == "psf/requests" else None
    if ca is not None and changes_certificate(row):
        raise ValueError("CA bundle overlay conflicts with this task's official certificate patch")
    visible = {"task": task, "source": {"dataSha256": digest, "harness": RELEASE["revision"], "image": images[task],
               "dataset": dataset_identity(req)},
               "base_commit": row["base_commit"], "problem_statement": row["problem_statement"],
               "execution_policy": EXECUTION_POLICY}
    if ca is not None:
        visible["source"]["caBundleSha256"] = hashlib.sha256(ca).hexdigest()
    path = Path(req["trial"]["staging"]) / phase
    path.mkdir(parents=True, exist_ok=True)
    if phase == "verify":
        saved = json.loads((Path(req["solve"]["output"]) / "collected/input/task.json").read_text())
        saved.pop("patch", None)
        if saved != visible:
            raise ValueError("Instance, dataset, image, CA bundle or execution policy changed since solve")
        private = {key: value for key, value in row.items() if key not in ("patch", "hints_text")}
        (path / "instance.json").write_text(json.dumps(private))
    elif req["trial"]["method"]["agent"] == "oracle":
        visible["patch"] = row["patch"]
    bundle = path / "ca-bundle.pem"
    if ca is not None:
        bundle.write_bytes(ca)
    elif bundle.exists():
        bundle.unlink()
    (path / "task.json").write_text(json.dumps(visible))
    return path, images[task]


def run_spec(path, image):
    mounts = [mount(path, "/input"), mount(HERE / "runtime.py", "/adapter/runtime.py")]
    if (path / "ca-bundle.pem").is_file():
        mounts.append(mount(path / "ca-bundle.pem", "/testbed/requests/cacert.pem"))
    return {"image": image, "root": True, "mounts": mounts,
            "env": {"PYTHONDONTWRITEBYTECODE": "1"}, "network": False, "workdir": "/testbed",
            "resources": {"cpus": 2, "memGB": 8, "gpus": 0}, "timeoutMin": 60}


def solve(req):
    run = run_spec(*stage(req, "solve"))
    run["collect"] = ["/input/task.json"]
    run["timeoutMin"] = req["trial"].get("timeoutMin") or 60
    method = req["trial"]["method"]
    if method["agent"] in ("oracle", "empty"):
        run["command"] = ["python", "/adapter/runtime.py", method["agent"]]
    elif method["agent"] == "external" and not method.get("candidate"):
        run["command"] = shlex.split(method["entrypoint"])
        if not run["command"] or not run["command"][0]:
            raise ValueError("External entrypoint must contain an executable")
        run["env"].update({"ORBIT_TASK_FILE": "/input/task.json", "ORBIT_METHOD_CONFIG": json.dumps(method.get("config") or {})})
        if (Path(req["trial"]["staging"]) / "solve/ca-bundle.pem").is_file():
            run["command"] = ["python", "/adapter/runtime.py", "candidate", *run["command"]]
        run["network"] = True
    else:
        run["network"] = True
        task = json.loads((Path(req["trial"]["staging"]) / "solve/task.json").read_text())
        run["agentTask"] = {"input": {"kind": "workspace"}, "instruction":
            "The repository is at /testbed.\nBase commit: " + task["base_commit"] + ".\n\n"
            + task["problem_statement"] + "\n\n"
            + EXECUTION_POLICY + " "
            "For repository checks, use the official testbed environment: source /opt/miniconda3/bin/activate; conda activate testbed. "
            "Its Python version may differ from the candidate agent runtime; do not replace it. "
            "You may write your final unified diff to $ORBIT_OUTPUT/model.patch. "
            "Otherwise Orbit exports tracked workspace changes against the base commit. Stage new files you intend to submit. "
            "Keep the original tests intact. Only model.patch is evaluated in a fresh container. "
            "An empty or inapplicable patch receives zero. Do not output a self-reported score."}
        run["agentTask"]["wrapper"] = ["python", "/adapter/runtime.py", "candidate", "--export-workspace-patch"]
    return {"spec": run}


def verify(req):
    run = run_spec(*stage(req, "verify"))
    cfg = req["benchmark"].get("config") or {}
    deps = Path(cfg["harnessDeps"])
    if not (deps / "swebench/harness/grading.py").is_file():
        raise ValueError("harnessDeps must contain the Python 3.11 SWE-bench 3.0.15 installation")
    run["mounts"] += [mount(req["solve"]["output"], "/solve"), mount(deps, "/deps"),
                      mount(Path(req["benchmark"]["path"]) / "swebench", "/native/swebench")]
    run["env"]["PYTHONPATH"] = "/native:/deps"
    run["network"] = True
    run["command"] = ["python", "/adapter/runtime.py", "verify"]
    return {"spec": run}


def score(req):
    try:
        result = json.loads((Path(req["verify"]["output"]) / "result.json").read_text())
        if result["task"] != req["trial"]["task"]:
            raise ValueError("Result task mismatch")
        if result.get("error"):
            return invalid("scorer_error", result["error"])
        if type(result["resolved"]) is not bool:
            raise ValueError("Native resolved must be boolean")
        details = {"resolved": result["resolved"], "harnessVersion": result.get("harnessVersion", "3.0.15")}
        if result.get("reason"):
            details["reason"] = str(result["reason"])[:2000]
        items = []
        for group in ("FAIL_TO_PASS", "PASS_TO_PASS"):
            status = result.get("tests_status", {}).get(group)
            if status is None:
                continue
            passed, failed = status["success"], status["failure"]
            details[f"{group}_passed"], details[f"{group}_failed"] = len(passed), len(failed)
            items.append({"criterion": group, "score": len(passed), "maxScore": len(passed) + len(failed),
                          "reasoning": ("Official failures (first 20): " + ", ".join(failed[:20]))[:2000]
                          if failed else "No failures in the official report"})
        return valid(int(result["resolved"]), review={"details": details, "items": items, "files": [
            {"label": "Submitted patch", "phase": "solve", "path": "model.patch", "kind": "text"},
            {"label": "Official test output", "phase": "verify", "path": "test_output.txt", "kind": "text"},
            {"label": "Official report", "phase": "verify", "path": "result.json", "kind": "json"}]})
    except (OSError, ValueError, KeyError, TypeError) as exc:
        return invalid("scorer_error", str(exc))


if __name__ == "__main__":
    sys.exit(main(tasks, solve, verify, score))
