"""A thin synchronous CLI client. Orbit's daemon remains the sole Run/lease owner."""
import asyncio
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import uuid

from .protocol import (REQUEST_SCHEMA, RESULT_SCHEMA, RESULT_PATH, digest, encode,
                       source_digest, validate_request, write_json)


class TaskError(RuntimeError):
    def __init__(self, message, *, run_id=None, request_id=None):
        super().__init__(message)
        self.run_id, self.request_id = run_id, request_id


class TaskRejected(TaskError):
    """The submission was explicitly rejected; no transport recovery is needed."""


class TaskConflict(TaskRejected):
    """A request identity or retained ticket belongs to a different submission."""


@dataclass(frozen=True)
class Ticket:
    """Keep this caller-owned file to recover an uncertain submission unchanged."""
    path: Path

    def __post_init__(self):
        object.__setattr__(self, "path", Path(self.path).resolve())

    def read(self):
        return json.loads(self.path.read_text())


class TaskClient:
    def __init__(self, *, project, work_root, python=None, orbit=("orbit",),
                 cpus=2, mem=4, gpus=0, timeout=60, env=None, pass_env=(),
                 backend="process", image=None, network=True):
        self.project = Path(project).resolve()
        self.work_root = Path(work_root).resolve()
        if self.work_root.is_relative_to(self.project):
            raise ValueError("work_root must be outside the source checkout")
        self.work_root.mkdir(parents=True, exist_ok=True)
        if backend not in ("process", "docker") or (backend == "docker") != bool(image):
            raise ValueError("Docker tasks require an image; process tasks must omit it")
        self.backend, self.image, self.network = backend, image, network
        self.python = str(python or ("python3" if backend == "docker" else sys.executable))
        self.orbit = [orbit] if isinstance(orbit, str) else list(orbit)
        self.resources = {"cpus": cpus, "memGB": mem, "gpus": gpus}
        if cpus <= 0 or mem <= 0 or gpus < 0 or int(gpus) != gpus or timeout <= 0:
            raise ValueError("positive CPU, memory and timeout, and integer GPUs are required")
        self.timeout = timeout
        self.env, self.pass_env = dict(env or {}), list(pass_env)
        for key in self.env:
            if re.search(r"KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL", key, re.I):
                raise ValueError(f"use pass_env for {key}; env values are persisted")
        self.runs = []
        self._pending = {}
        self._lock = threading.RLock()
        self._closing = False

    def _call(self, *args, payload=None, timeout=660, allow_failure=False):
        try:
            result = subprocess.run([*self.orbit, *args], input=payload, text=True,
                                    capture_output=True, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise TaskError(f"orbit {args[0]}: {exc}") from exc
        if result.returncode and not allow_failure:
            try:
                body = json.loads(result.stdout)
            except ValueError:
                body = {}
            error = body.get("error") if isinstance(body, dict) else None
            if isinstance(error, dict) and error.get("kind") == "rejected":
                cls = TaskConflict if error.get("status") == 409 else TaskRejected
                raise cls(error.get("message") or "submission rejected")
            if isinstance(body, dict) and body.get("ok") is False:
                raise TaskRejected(result.stderr.strip() or "submission preflight failed")
            raise TaskError(result.stderr.strip() or (error.get("message") if isinstance(error, dict) else None)
                            or f"orbit {args[0]} exited {result.returncode}")
        return result

    def _plan(self, spec):
        plan = json.loads(self._call("submit", "-", "--plan", "--json", payload=encode(spec).decode()).stdout)
        if (not isinstance(plan.get("spec"), dict) or plan.get("folder") != ""
                or not re.fullmatch(r"sha256:[a-f0-9]{64}", plan.get("payloadDigest", ""))):
            raise TaskError("invalid submission plan; use the CLI packaged with this SDK")
        return plan

    def _ticket_identity(self, data):
        planned = self._plan(data["spec"])["payloadDigest"]
        if data.get("payload_digest", planned) != planned:
            raise TaskConflict("ticket RunSpec changed; create a new ticket for changed configuration",
                               request_id=data["request_id"])
        return planned

    def _match(self, run, identity, payload_digest):
        if not isinstance(run, dict) or not isinstance(run.get("id"), str) or (
                run.get("submission") or {}).get("requestId") != identity:
            raise TaskError("mismatched submission acknowledgement", request_id=identity)
        if run["submission"].get("payloadDigest") != payload_digest:
            raise TaskConflict("request identity already belongs to a different RunSpec", request_id=identity)

    def directory(self):
        return Path(tempfile.mkdtemp(prefix="task-", dir=self.work_root))

    def prepare(self, *, adapter, worker, payload, context, directory=None, request_id=None):
        identity = str(uuid.UUID(request_id)) if request_id else str(uuid.uuid4())
        directory = Path(directory) if directory is not None else self.directory()
        if not directory.resolve().is_relative_to(self.work_root):
            raise ValueError("task directory must belong to work_root")
        sdk = directory / "sdk" / "orbit_tasks"
        shutil.copytree(Path(__file__).parent, sdk,
                        ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        request = validate_request({"schema": REQUEST_SCHEMA, "request_id": identity,
                    "adapter": adapter, "worker": worker, "context": context,
                    "payload": payload, "sdk_sha256": source_digest(sdk)})
        input_path = directory / "request.json"
        input_sha = write_json(input_path, request)
        runtime_dir = Path("/orbit-task") if self.backend == "docker" else directory
        spec = {"backend": self.backend, "project": str(self.project),
                "command": [self.python, "-u", "-B", str(runtime_dir / "sdk/orbit_tasks/worker.py"),
                            str(runtime_dir / "request.json"), input_sha],
                "resources": self.resources, "timeoutMin": self.timeout,
                "name": f"{adapter} {context['task_id']}"[:100], "group": context["experiment_id"],
                "tags": {"integration": "task-adapter", "task.adapter": adapter,
                         "task.input_sha256": input_sha,
                         **{f"task.{k}": str(v) for k, v in context.items()}},
                "env": self.env, "passEnv": self.pass_env, "network": self.network}
        if self.backend == "docker":
            spec.update(image=self.image, mounts=[{"source": str(directory),
                                                 "target": "/orbit-task", "mode": "ro"}])
        ticket = Ticket(directory / "submission.json")
        plan = self._plan(spec)
        write_json(ticket.path, {"request_id": identity, "spec": plan["spec"],
                                "payload_digest": plan["payloadDigest"], "request": request})
        return ticket

    def lookup(self, request_id):
        return json.loads(self._call("submission", str(uuid.UUID(request_id)), "--json").stdout)["run"]

    def check(self, ticket):
        """Run Orbit admission checks without submitting or reserving resources."""
        result = self._call("submit", "-", "--check", "--json",
                            payload=encode(ticket.read()["spec"]).decode(), allow_failure=True)
        return json.loads(result.stdout)

    def submit(self, ticket):
        data = ticket.read()
        identity = data["request_id"]
        expected = self._ticket_identity(data)
        with self._lock:
            if self._closing:
                raise TaskError("client is closing", request_id=identity)
            prior = self._pending.get(identity)
            if prior and prior["payload_digest"] != expected:
                raise TaskConflict("request identity already belongs to a different RunSpec", request_id=identity)
            self._pending[identity] = prior or {"run_id": None, "payload_digest": expected}
        try:
            result = self._call("submit", "-", "--request-id", identity, "--json",
                                payload=encode(data["spec"]).decode())
            run = json.loads(result.stdout)
        except TaskRejected:
            with self._lock:
                if prior is None:
                    self._pending.pop(identity, None)
            raise
        except (TaskError, ValueError) as exc:
            # A lost acknowledgement is recovered by identity, never by a new submission.
            try:
                run = self.lookup(identity)
            except (TaskError, ValueError):
                run = None
            if run is None:
                raise TaskError(f"submission uncertain; retain {ticket.path} and query {identity}: {exc}",
                                request_id=identity) from exc
        try:
            self._match(run, identity, expected)
        except TaskConflict:
            with self._lock:
                if prior is None:
                    self._pending.pop(identity, None)
            raise
        with self._lock:
            self._pending[identity] = {"run_id": run["id"], "payload_digest": expected}
            if run["id"] not in self.runs:
                self.runs.append(run["id"])
            closing = self._closing
        if closing:
            self.cancel(run["id"])
            raise TaskError("task cancelled while submitting", run_id=run["id"], request_id=identity)
        return run

    def wait(self, run_id):
        result = self._call("wait", run_id, "--json", timeout=None, allow_failure=True)
        try:
            runs = json.loads(result.stdout)
            if not isinstance(runs, list) or len(runs) != 1 or runs[0].get("id") != run_id:
                raise ValueError("mismatched wait response")
            run = runs[0]
        except (ValueError, AttributeError) as exc:
            raise TaskError(result.stderr.strip() or str(exc), run_id=run_id) from exc
        if run.get("cleanup") != "done":
            raise TaskError(f"cleanup not confirmed: {run.get('cleanup')}", run_id=run_id)
        with self._lock:
            self._pending = {k: v for k, v in self._pending.items() if v["run_id"] != run_id}
        return run

    def collect(self, run_id, ticket):
        data = ticket.read()
        expected_digest = self._ticket_identity(data)
        run = self.wait(run_id)
        self._match(run, data["request_id"], expected_digest)
        if run.get("state") != "succeeded":
            raise TaskError(f"task {run_id}: {run.get('state')}: {run.get('reason')}", run_id=run_id)
        data = ticket.read()
        try:
            receipt = json.loads(self._call("artifact", run_id, RESULT_PATH).stdout)
            expected = data["request"]
            if (receipt.get("schema") != RESULT_SCHEMA or receipt.get("run_id") != run_id
                    or receipt.get("request_id") != data["request_id"]
                    or receipt.get("input_sha256") != digest(encode(expected))
                    or receipt.get("adapter") != expected["adapter"]
                    or receipt.get("context") != expected["context"]
                    or receipt.get("status") != "completed"
                    or not isinstance(receipt.get("result"), dict)):
                raise ValueError("task receipt does not match the submission")
            return receipt
        except (ValueError, AttributeError, TaskError) as exc:
            raise TaskError(f"invalid result for {run_id}: {exc}", run_id=run_id) from exc

    def execute(self, ticket):
        run = None
        try:
            run = self.submit(ticket)
            return self.collect(run["id"], ticket)
        except BaseException:
            if run is not None:
                self.cancel(run["id"])
            raise

    async def execute_async(self, ticket):
        job = asyncio.create_task(asyncio.to_thread(self.execute, ticket))
        try:
            return await asyncio.shield(job)
        except asyncio.CancelledError:
            try:
                await asyncio.to_thread(self.close)
            except TaskError:
                # Submission may still be in flight. A late acknowledgement sees _closing.
                pass
            try:
                await job
            except TaskError:
                pass
            await asyncio.to_thread(self.close)
            raise

    def cancel(self, run_id):
        self._call("cancel", run_id)
        self.wait(run_id)

    def close(self):
        with self._lock:
            self._closing = True
            pending = dict(self._pending)
        errors = []
        for identity, entry in pending.items():
            run_id = entry["run_id"]
            try:
                if run_id is None:
                    recovered = self.lookup(identity)
                    if recovered is None:
                        raise TaskError(f"submission {identity} is still uncertain; keep its ticket")
                    self._match(recovered, identity, entry["payload_digest"])
                    run_id = recovered["id"]
                self.cancel(run_id)
            except (TaskError, ValueError) as exc:
                errors.append(str(exc))
        if errors:
            raise TaskError("cleanup not confirmed: " + "; ".join(errors))

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
