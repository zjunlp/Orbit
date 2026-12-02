"""A synchronous HarnessGrad trial_executor backed by ordinary Orbit Runs.

The caller owns rounds, candidates, native input declarations and result aggregation.
All Orbit operations use the installed CLI's authenticated HTTP client.
"""
import json
from pathlib import Path
import re
import subprocess
import sys
import threading
import uuid


class OrbitTaskError(RuntimeError):
    def __init__(self, message, *, run_id=None, request_id=None):
        super().__init__(message)
        self.run_id = run_id
        self.request_id = request_id


def _json_path(value):
    if isinstance(value, Path):
        return str(value)
    raise TypeError(f"native option {type(value).__name__} cannot cross a process boundary")


class OrbitTrialExecutor:
    def __init__(self, *, project, experiment, round_no, python=None, cpus=2, mem=4,
                 gpus=0, timeout=60, env=None, pass_env=(), orbit=("orbit",)):
        self.project = str(Path(project).resolve())
        self.experiment = experiment
        self.round_no = round_no
        self.python = str(python or sys.executable)
        self.resources = {"cpus": cpus, "mem": mem, "gpus": gpus, "timeout": timeout}
        self.env = dict(env or {})
        self.pass_env = tuple(pass_env)
        self.orbit = [orbit] if isinstance(orbit, str) else list(orbit)
        self.runs = []
        self._active = set()
        self._lock = threading.Lock()

    def _call(self, *args, payload=None, timeout=660, allow_failure=False):
        try:
            completed = subprocess.run([*self.orbit, *args], input=payload, text=True,
                                       capture_output=True, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise OrbitTaskError(f"orbit {args[0]}: {exc}") from exc
        if completed.returncode and not allow_failure:
            raise OrbitTaskError(completed.stderr.strip() or f"orbit {args[0]} exited {completed.returncode}")
        return completed

    def submit(self, repo, task, *, request_id=None, **options):
        from orbit_harnessgrad_task import OPTIONS
        unsupported = {k for k, value in options.items() if k not in OPTIONS and value is not None}
        if unsupported:
            raise ValueError("unsupported cross-process native options: " + ", ".join(sorted(unsupported)))
        options = {k: value for k, value in options.items() if k in OPTIONS}
        request = {"schema": "orbit.harnessgrad-task/1", "harness": str(Path(repo).resolve()),
                   "task": task, "context": {"experiment": self.experiment, "round": self.round_no},
                   "options": options}
        payload = json.dumps(request, default=_json_path, ensure_ascii=False, allow_nan=False)
        identity = str(uuid.UUID(request_id)) if request_id else str(uuid.uuid4())
        args = ["harnessgrad-task", "-", "--project", self.project, "--python", self.python,
                "--request-id", identity, "--json"]
        for key, value in self.resources.items():
            args.extend(["--" + key, str(value)])
        for key, value in self.env.items():
            if re.search(r"KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL", key, re.I):
                raise ValueError(f"use pass_env for credential {key}; env values are stored in RunSpec")
            args.extend(["--env", f"{key}={value}"])
        for key in self.pass_env:
            args.extend(["--pass-env", key])
        try:
            run = json.loads(self._call(*args, payload=payload).stdout)
        except (OrbitTaskError, ValueError, subprocess.TimeoutExpired) as exc:
            raise OrbitTaskError(f"task submission {identity}: {exc}; inspect orbit submission {identity} --json before retrying",
                                 request_id=identity) from exc
        if not isinstance(run, dict) or not isinstance(run.get("id"), str):
            raise OrbitTaskError("invalid task submission response", request_id=identity)
        if (run.get("submission") or {}).get("requestId") != identity:
            raise OrbitTaskError("task submission returned a mismatched request identity",
                                 run_id=run.get("id"), request_id=identity)
        with self._lock:
            if run["id"] not in self.runs:
                self.runs.append(run["id"])
            self._active.add(run["id"])
        return run

    def lookup(self, request_id):
        identity = str(uuid.UUID(request_id))
        return json.loads(self._call("submission", identity, "--json").stdout)["run"]

    def collect(self, run_id):
        try:
            waited = self._call("wait", run_id, "--json", timeout=None, allow_failure=True)
        except OrbitTaskError as exc:
            raise OrbitTaskError(f"task {run_id}: cannot wait: {exc}", run_id=run_id) from exc
        try:
            runs = json.loads(waited.stdout)
            if not isinstance(runs, list) or len(runs) != 1 or not isinstance(runs[0], dict):
                raise ValueError("expected exactly one Run")
            run = runs[0]
        except (ValueError, IndexError, KeyError, TypeError) as exc:
            raise OrbitTaskError(waited.stderr.strip() or "invalid Orbit wait response", run_id=run_id) from exc
        if run.get("id") != run_id:
            raise OrbitTaskError("Orbit wait returned a different run", run_id=run_id)
        if run.get("cleanup") == "done" and run.get("state") in ("succeeded", "failed", "cancelled", "lost"):
            with self._lock:
                self._active.discard(run_id)
        if run.get("state") != "succeeded" or run.get("cleanup") != "done" or waited.returncode:
            raise OrbitTaskError(f"task {run_id}: {run.get('state')}, cleanup={run.get('cleanup')}; {run.get('reason') or waited.stderr.strip()}",
                                 run_id=run_id)
        try:
            receipt = json.loads(self._call("artifact", run_id, "harnessgrad/task-result.json").stdout)
        except (OrbitTaskError, ValueError) as exc:
            raise OrbitTaskError(f"task {run_id}: cannot read native result: {exc}", run_id=run_id) from exc
        if not isinstance(receipt, dict):
            raise OrbitTaskError("native task receipt must be an object", run_id=run_id)
        tags = (run.get("spec") or {}).get("tags", {})
        if (receipt.get("schema") != "orbit.harnessgrad-task-result/1"
                or receipt.get("orbit_run_id") != run_id
                or not tags.get("hg.request_sha256")
                or receipt.get("request_sha256") != tags.get("hg.request_sha256")
                or receipt.get("task_id") != tags.get("hg.task")
                or receipt.get("exit_code") != 0
                or not isinstance(receipt.get("result"), dict)):
            raise OrbitTaskError("native task receipt is missing or does not match its Run", run_id=run_id)
        with self._lock:
            self._active.discard(run_id)
        return receipt

    def cancel(self, run_id):
        self._call("cancel", run_id)

    def cancel_all(self):
        with self._lock:
            active = tuple(self._active)
        errors = []
        for run_id in active:
            try:
                self.cancel(run_id)
            except OrbitTaskError as exc:
                errors.append(f"{run_id}: {exc}")
        if errors:
            raise OrbitTaskError("cancellation not confirmed: " + "; ".join(errors))

    def __call__(self, repo, task, **options):
        run = None
        try:
            run = self.submit(repo, task, **options)
            receipt = self.collect(run["id"])
        except KeyboardInterrupt:
            if run is not None:
                try:
                    self.cancel(run["id"])
                except OrbitTaskError as exc:
                    print(f"cancel task {run['id']} manually: {exc}", file=sys.stderr)
            raise
        except OrbitTaskError as exc:
            return {"task_id": task["task_id"], "invalid": {"stage": "orbit task execution",
                    "service": None, "detail": str(exc)},
                    "orbit": {"run_id": exc.run_id or (run["id"] if run else None), "request_id": exc.request_id}}
        from eval.observe import trial_dispatch
        status = receipt.get("dispatch", "unknown")
        trial_dispatch.mark(status if status in ("dispatched", "not_dispatched", "unknown") else "unknown")
        return receipt["result"]

    def __enter__(self):
        return self

    def __exit__(self, kind, value, traceback):
        try:
            self.cancel_all()
        except OrbitTaskError as exc:
            if kind is None:
                raise
            print(str(exc), file=sys.stderr)
