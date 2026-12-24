"""Caller-owned evaluation receipts. The daemon remains the only job state writer."""
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import tempfile

from .protocol import encode


class EvaluationError(RuntimeError):
    def __init__(self, message, *, job_id=None, request_id=None, detail=None, retryable=False):
        super().__init__(message)
        self.job_id, self.request_id, self.detail = job_id, request_id, detail
        self.retryable = retryable


class EvaluationRejected(EvaluationError):
    """A definite rejection; lookup must not turn it into a successful old result."""


class EvaluationConflict(EvaluationRejected):
    """A request identity is already associated with different evaluation settings."""


@dataclass(frozen=True)
class Ticket:
    path: Path

    def __post_init__(self):
        object.__setattr__(self, "path", Path(self.path).resolve())

    def read(self):
        return json.loads(self.path.read_text())

    def _save(self, data):
        # The original request never changes. Publish its receipt before the next external action.
        with tempfile.NamedTemporaryFile(dir=self.path.parent, delete=False) as stream:
            try:
                stream.write(encode(data))
                stream.flush()
                os.fsync(stream.fileno())
                os.replace(stream.name, self.path)
            finally:
                Path(stream.name).unlink(missing_ok=True)


@contextmanager
def claim(directory):
    """One controller per logical evaluation, even across processes. Crashes release the lock."""
    import fcntl
    path = Path(directory).resolve()
    path.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_RDONLY)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise EvaluationConflict(f"checkpoint already in use: {path}") from exc
        yield Ticket(path / "ticket.json")
    finally:
        os.close(fd)


def fingerprint(value):
    return "sha256:" + hashlib.sha256(encode(value)).hexdigest()


def save_acknowledgement(ticket, data, job):
    """Freeze the daemon's selection once, outside the request covered by payload_digest."""
    receipt = data.get("checkpoint")
    implicit = not data["body"].get("tasks") and not data["body"].get("samplePlan")
    if receipt is None:
        if not implicit:
            return
        receipt = data.setdefault("acknowledgement", {})
    if "job_id" in receipt:
        if receipt["job_id"] != job["id"]:
            raise EvaluationConflict("Job differs from the original acknowledgement")
        return
    if implicit and job.get("submittedTaskSet") and job["submittedTaskSet"] != job.get("taskSet"):
        raise EvaluationConflict("job task set expanded before the original selection was recorded",
                                 job_id=job["id"], request_id=data["request_id"])
    receipt["job_id"] = job["id"]
    if implicit:
        receipt["tasks"] = job["spec"]["tasks"]
    ticket._save(data)


def check_scope(data, job, trials):
    """A consolidation may extend the Job while retaining its original submission identity."""
    spec = data["body"]
    if spec.get("samplePlan"):
        slots = [(s["taskId"], None, s["sampleId"]) for s in spec["samplePlan"]["items"]]
    else:
        receipt = data.get("checkpoint") or data.get("acknowledgement", {})
        tasks = spec.get("tasks") or receipt.get("tasks")
        if not tasks or receipt.get("job_id", job["id"]) != job["id"]:
            raise EvaluationConflict("cannot verify the original evaluation scope from this ticket",
                                     job_id=job["id"], request_id=data["request_id"])
        slots = [(task, seed, None) for task in tasks for seed in range(1, spec.get("seeds", 1) + 1)]
    expected = Counter((m["name"], *slot) for m in spec["methods"] for slot in slots)
    actual = Counter((t["method"], t["task"], t.get("seed"), t.get("sampleRef")) for t in trials)
    if expected != actual:
        raise EvaluationConflict("report sample coverage differs from the original evaluation",
                                 job_id=job["id"], request_id=data["request_id"])
