"""Caller-owned evaluation receipts. The daemon remains the only job state writer."""
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass
import errno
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


def _same_file(path, stream, directory=None):
    try:
        return os.path.samestat(os.lstat(path, dir_fd=directory), os.fstat(stream.fileno()))
    except FileNotFoundError:
        return False


def _write(stream, payload, path):
    stream.write(payload)
    stream.flush()
    os.fsync(stream.fileno())
    if not _same_file(path, stream):
        raise EvaluationConflict("ticket staging file changed")


@dataclass(frozen=True)
class Ticket:
    path: Path

    def __post_init__(self):
        object.__setattr__(self, "path", Path(self.path).resolve())

    def read(self):
        return json.loads(self.path.read_text(encoding="utf-8"))

    def _save(self, data, *, create_in=None):
        # The original request never changes. Publish its receipt before the next external action.
        payload = encode(data)
        with tempfile.NamedTemporaryFile(dir=self.path.parent, delete=False) as stream:
            try:
                _write(stream, payload, stream.name)
                if create_in is None:
                    return os.replace(stream.name, self.path)
                try:
                    return os.link(stream.name, self.path)
                except OSError as exc:
                    if exc.errno not in (errno.EOPNOTSUPP, errno.ENOSYS, errno.EPERM):
                        raise
            finally:
                if _same_file(stream.name, stream):
                    Path(stream.name).unlink(missing_ok=True)

        # Only prepare() owns a new private directory. On a linkless filesystem the new file
        # may be visible during writing, but an existing ticket can never be overwritten.
        fd = os.open(self.path.name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=create_in)
        with os.fdopen(fd, "wb") as stream:
            try:
                _write(stream, payload, self.path)
            except BaseException:
                if _same_file(self.path.name, stream, create_in):
                    os.unlink(self.path.name, dir_fd=create_in)
                raise


@contextmanager
def claim(directory, *, create=True):
    """One controller per logical evaluation, even across processes. Crashes release the lock."""
    import fcntl
    path = Path(directory).resolve()
    if create:
        path.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    except FileNotFoundError:
        raise EvaluationError(f"no evaluation checkpoint at {path / 'ticket.json'}") from None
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
    try:
        ticket._save(data)
    except OSError as exc:
        error = EvaluationError(
            f"Job {job['id']} was accepted, but its receipt could not be saved at {ticket.path}: "
            f"{exc}. Keep the original ticket and request ID {data['request_id']} for recovery.",
            job_id=job["id"], request_id=data["request_id"],
        )
        error.ticket = ticket
        raise error from exc


def check_scope(data, job, trials):
    """A consolidation may extend the Job while retaining its original submission identity."""
    spec = data["body"]
    if spec.get("samplePlan"):
        slots = ((s["taskId"], None, s["sampleId"]) for s in spec["samplePlan"]["items"])
    else:
        receipt = data.get("checkpoint") or data.get("acknowledgement", {})
        tasks = spec.get("tasks") or receipt.get("tasks")
        if not tasks or receipt.get("job_id", job["id"]) != job["id"]:
            raise EvaluationConflict("cannot verify the original evaluation scope from this ticket",
                                     job_id=job["id"], request_id=data["request_id"])
        slots = ((task, seed, None) for task in tasks for seed in range(1, spec.get("seeds", 1) + 1))
    remaining = Counter((m["name"], *slot) for slot in slots for m in spec["methods"])
    remaining.subtract((t["method"], t["task"], t.get("seed"), t.get("sampleRef")) for t in trials)
    if any(remaining.values()):
        raise EvaluationConflict("report sample coverage differs from the original evaluation",
                                 job_id=job["id"], request_id=data["request_id"])
