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


def check_scope(data, job, trials):
    """A consolidation may extend the Job while retaining its original submission identity."""
    spec = data["body"]
    if spec.get("samplePlan"):
        slots = [(s["taskId"], None, s["sampleId"]) for s in spec["samplePlan"]["items"]]
    else:
        tasks = spec.get("tasks") or data.get("checkpoint", {}).get("tasks") or job["spec"]["tasks"]
        slots = [(task, seed, None) for task in tasks for seed in range(1, spec.get("seeds", 1) + 1)]
    expected = Counter((m["name"], *slot) for m in spec["methods"] for slot in slots)
    actual = Counter((t["method"], t["task"], t.get("seed"), t.get("sampleRef")) for t in trials)
    if expected != actual:
        raise EvaluationConflict("report sample coverage differs from the original evaluation",
                                 job_id=job["id"], request_id=data["request_id"])
