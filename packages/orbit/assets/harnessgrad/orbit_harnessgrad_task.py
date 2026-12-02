"""Run exactly one native HarnessGrad trial inside an existing Orbit process Run."""
import base64
import hashlib
import inspect
import json
import os
from pathlib import Path
import signal
import sys

OPTIONS = {"sandbox", "timeout_s", "verify_timeout_s", "setup", "verifier", "env",
           "run_id", "run_seed", "trial_id", "recordings_root", "observation",
           "harness_runtime_identity", "dataset_runtime_identity", "_expected_external", "_private_paths"}


def decode(argv):
    raw = base64.b64decode("".join(argv), validate=True)
    if len(raw) > 512 * 1024:
        raise ValueError("native task request exceeds 512 KiB")
    return json.loads(raw)


def prepare(request):
    if sys.version_info < (3, 12):
        raise ValueError("HarnessGrad requires Python 3.12+")
    sys.path.insert(0, str(Path.cwd()))
    from eval.run.runner import run_one
    from harnessgrad.trusted_runner import _tree_sha
    if request.get("schema") != "orbit.harnessgrad-task/1":
        raise ValueError("unsupported native task request schema")
    repo = Path(request["harness"])
    if not repo.is_absolute() or not (repo / "harness.json").is_file():
        raise ValueError("harness must be an absolute candidate directory with harness.json")
    options = request.get("options", {})
    if set(options) - OPTIONS:
        raise ValueError("unsupported native task options: " + ", ".join(sorted(set(options) - OPTIONS)))
    if options.get("sandbox", True) is not True:
        raise ValueError("Orbit tasks require the native sandbox")
    inspect.signature(run_one).bind(repo, request["task"], **options)
    native_id = options.get("run_id") or request["context"]["experiment"]
    if not isinstance(native_id, str) or not native_id:
        raise ValueError("native run_id must be nonempty")
    options = {**options, "sandbox": True, "run_id": native_id}
    actual = {"expected_harness_sha256": _tree_sha(repo)}
    for key, value in actual.items():
        if request.get(key) is not None and request[key] != value:
            raise ValueError(key + " changed; refusing to run different source bytes")
    return {**request, "harness": str(repo.resolve()), "options": options, **actual}


def describe(argv):
    return {"jobs": 1, "request": prepare(decode(argv))}


def main():
    output = Path(os.environ["ORBIT_OUTPUT"]) / "harnessgrad"
    output.mkdir(parents=True, exist_ok=True)
    raw = base64.b64decode("".join(sys.argv[1:]), validate=True)
    request = json.loads(raw)
    receipt = {"schema": "orbit.harnessgrad-task-result/1",
               "orbit_run_id": os.environ["ORBIT_RUN_ID"],
               "request_sha256": hashlib.sha256(raw).hexdigest(),
               "task_id": request["task"]["task_id"], "context": request["context"],
               "result": None, "dispatch": "unknown", "exit_code": None, "error": None}
    destination = output / "task-result.json"

    def save():
        pending = destination.with_suffix(".tmp")
        pending.write_text(json.dumps(receipt, ensure_ascii=False, allow_nan=False) + "\n")
        pending.replace(destination)

    def interrupted(signum, _frame):
        raise KeyboardInterrupt(f"Orbit stopped task (signal {signum})")

    save()
    code = 2
    try:
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, interrupted)
        cpus = float(os.environ["ORBIT_RUN_CPUS"])
        memory = int(float(os.environ["ORBIT_RUN_MEM_GB"]) * 1024)
        if cpus < 0.01 or memory < 16:
            raise ValueError("task lease is too small for native resource enforcement")
        os.environ["HG_SANDBOX_CPUS"] = str(cpus)
        os.environ["HG_SANDBOX_MEMORY_MB"] = str(memory)
        prepared = prepare(request)
        # The native parent-of-parent default can bind /tmp read-only over task scratch.
        os.environ["HARNESSGRAD_WORK_ROOT"] = prepared["harness"]
        receipt["work_root"] = prepared["harness"]
        from eval.run.integrity import content_sha, PLATFORM_ROOT
        from eval.containers.sandbox import envelope
        pids = int(os.environ.get("HG_SANDBOX_PIDS", "1024"))
        if pids < 1:
            raise ValueError("HG_SANDBOX_PIDS must be positive")
        limits = envelope(limits={"cpus": cpus, "memory": f"{memory}M", "pids": pids})
        receipt["subject_limits"] = limits
        receipt["harness_sha256"] = prepared["expected_harness_sha256"]
        receipt["platform_sha256"] = content_sha(PLATFORM_ROOT)
        save()
        if not limits["applied"]:
            raise ValueError("native resource limits unavailable: " + limits.get("reason", "unknown"))
        from eval.run.runner import run_one, _observations_for
        from eval.observe import trial_dispatch
        options = dict(prepared["options"])
        if options.get("recordings_root") is not None:
            options["recordings_root"] = Path(options["recordings_root"])
        if "_private_paths" in options:
            options["_private_paths"] = tuple(Path(p) for p in options["_private_paths"])
        if options.get("observation") is None and (options.get("env") or {}).get("kind") == "exec":
            options["observation"] = _observations_for(
                {request["task"]["task_id"]: options["env"]}, [prepared["task"]],
                run_id=receipt["orbit_run_id"],
            ).get(request["task"]["task_id"])
        observed = {}
        marker = trial_dispatch.enter(observed)
        try:
            receipt["result"] = run_one(Path(prepared["harness"]), prepared["task"], **options)
        finally:
            trial_dispatch.leave(marker)
            receipt["dispatch"] = observed.get("status", "unknown")
        prepare(prepared)
        if content_sha(PLATFORM_ROOT) != receipt["platform_sha256"]:
            raise ValueError("native platform changed during task execution")
        code = 0
    except KeyboardInterrupt as exc:
        code = 130
        receipt["error"] = str(exc)
    except Exception as exc:
        receipt["error"] = f"{type(exc).__name__}: {exc}"
        print("HarnessGrad task: " + receipt["error"], file=sys.stderr)
    finally:
        receipt["exit_code"] = code
        save()
    return code


if __name__ == "__main__":
    raise SystemExit(main())
