"""Benchmark evaluation through Orbit's CLI and existing daemon-owned jobs."""
import asyncio
from dataclasses import dataclass
import json
import math
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import time
import uuid

from .protocol import encode, write_json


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


class EvaluationClient:
    # A report is published right after its trials end; wait this long for it before giving up.
    report_attempts, report_delay = 10, 3
    def __init__(self, *, work_root, orbit=("orbit",), folder=""):
        self.work_root = Path(work_root).resolve()
        self.work_root.mkdir(parents=True, exist_ok=True)
        self.orbit = [orbit] if isinstance(orbit, str) else list(orbit)
        self.folder = folder
        self._pending = {}
        self._lock = threading.RLock()
        self._closing = False

    def _call(self, *args, payload=None, timeout=660, allow_failure=False):
        try:
            result = subprocess.run([*self.orbit, *args], input=payload, text=True,
                                    capture_output=True, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise EvaluationError(f"Orbit CLI could not complete: {exc}",
                                  retryable=isinstance(exc, subprocess.TimeoutExpired)) from exc
        if result.returncode and not allow_failure:
            try:
                error = json.loads(result.stdout).get("error", {})
            except (ValueError, AttributeError):
                error = {}
            if not isinstance(error, dict):
                error = {}
            message = error.get("message") or result.stderr.strip() or f"orbit exited {result.returncode}"
            kind = error.get("kind")
            status = error.get("status")
            retryable = (status in (408, 429) or status >= 500) if isinstance(status, int) else (
                message.removeprefix('orbit: ') in (
                    'fetch failed', 'The operation was aborted due to timeout',
                    'This operation was aborted'))
            if kind == "rejected" and not retryable:
                cls = EvaluationConflict if error.get("status") == 409 else EvaluationRejected
                raise cls(message)
            raise EvaluationError(message, retryable=retryable)
        return result

    def _read(self, *args, payload=None):
        for attempt in range(3):
            try:
                return self._call(*args, payload=payload)
            except EvaluationError as exc:
                if isinstance(exc, EvaluationRejected) or not exc.retryable or attempt == 2:
                    raise
                time.sleep(attempt + 1)

    def integrations(self, family=None, *, integration=None):
        """Discover supported families and cached registration links without listing tasks."""
        selected = [] if family is None else [family]
        if integration is not None:
            selected.extend(["--integration", integration])
        return json.loads(self._read("bench", "catalog", *selected, "--static", "--json").stdout)["supported"]

    def catalog(self, benchmark, *, agent=None):
        """List every task, with structural restrictions for the selected Agent when specified."""
        options = [] if agent is None else ["--method", agent]
        return json.loads(self._read("bench", "info", benchmark, *options, "--json").stdout)

    def preparation_plan(self, family, *, integration=None, directory=None, registration_file=None,
                         reuse=None, values=None, authorized=()):
        """Preview daemon-local preparation requirements without executing or downloading."""
        args = ["bench", "prepare", family, "--plan", "--json"]
        for flag, value in (("--integration", integration), ("--directory", directory),
                            ("--registration-file", registration_file)):
            if value is not None:
                args.extend([flag, str(value)])
        for flag, fields in (("--reuse", reuse), ("--set", values)):
            args.extend(f"{flag}={key}={value}" for key, value in (fields or {}).items())
        args.extend(f"--authorized={key}" for key in authorized)
        return json.loads(self._read(*args).stdout)

    def job(self, job_id):
        """Read a submitted job with its frozen methods and trials, including plugin submissions."""
        return json.loads(self._read("bench", "show", job_id, "--json").stdout)

    def check(self, body):
        """Resolve the current selection on the daemon without reserving a job."""
        if body.get("expectedBenchmarkContentDigest"):
            self._plan(body, self.folder)
        return json.loads(self._call("bench", "submit", "-", "--check", "--json",
                                     "--folder", self.folder, payload=encode(body).decode()).stdout)

    def _plan(self, body, folder):
        plan = json.loads(self._call("bench", "submit", "-", "--plan", "--json",
                                    "--folder", folder, payload=encode(body).decode()).stdout)
        if (not isinstance(plan.get("body"), dict) or plan.get("folder") != folder
                or not re.fullmatch(r"sha256:[a-f0-9]{64}", plan.get("payloadDigest", ""))):
            raise EvaluationError("invalid benchmark plan; use the CLI packaged with this SDK")
        if body.get("expectedBenchmarkContentDigest") and (
                "bench.expectedBenchmarkContentDigest" not in plan.get("enforcedChecks", [])
                or plan["body"].get("expectedBenchmarkContentDigest") != body["expectedBenchmarkContentDigest"]):
            raise EvaluationError("CLI cannot enforce the benchmark content pin")
        if body.get("expectedIdentities") and (
                "bench.expectedIdentities" not in plan.get("enforcedChecks", [])
                or plan["body"].get("expectedIdentities") != body["expectedIdentities"]):
            raise EvaluationRejected("CLI cannot enforce the selected Harness identity; upgrade the CLI")
        return plan

    def prepare(self, body, *, request_id=None, context=None):
        if body.get("requestId") is not None:
            raise ValueError("pass request_id separately from the benchmark submission")
        identity = str(uuid.UUID(request_id)) if request_id else str(uuid.uuid4())
        plan = self._plan(body, self.folder)
        directory = Path(tempfile.mkdtemp(prefix="evaluation-", dir=self.work_root))
        ticket = Ticket(directory / "ticket.json")
        write_json(ticket.path, {"schema": "orbit.evaluation-ticket/1", "request_id": identity,
                                "body": plan["body"], "folder": self.folder,
                                "payload_digest": plan["payloadDigest"], "context": context or {}})
        return ticket

    def _identity(self, data):
        if data.get("schema") != "orbit.evaluation-ticket/1":
            raise EvaluationConflict("unsupported evaluation ticket")
        uuid.UUID(data["request_id"])
        plan = self._plan(data["body"], data["folder"])
        if data["payload_digest"] != plan["payloadDigest"]:
            raise EvaluationConflict("evaluation ticket changed; prepare a new request identity")
        return plan["payloadDigest"]

    def _match(self, job, identity, digest):
        submission = job.get("submission") or {}
        if not job.get("id") or submission.get("requestId") != identity:
            raise EvaluationError("mismatched evaluation acknowledgement", request_id=identity)
        if submission.get("payloadDigest") != digest:
            raise EvaluationConflict("request identity belongs to a different benchmark submission",
                                     request_id=identity)

    def lookup(self, request_id):
        return json.loads(self._read("bench", "submission", str(uuid.UUID(request_id)), "--json").stdout)["job"]

    def submit(self, ticket):
        data = ticket.read()
        identity, digest = data["request_id"], self._identity(data)
        with self._lock:
            if self._closing:
                raise EvaluationError("evaluation client is closing")
            prior = self._pending.get(identity)
            if prior and prior["digest"] != digest:
                raise EvaluationConflict("request identity has different evaluation settings")
            entry = prior or {"job_id": None, "digest": digest}
            self._pending[identity] = entry
        try:
            result = self._call("bench", "submit", "-", "--request-id", identity, "--json",
                                "--folder", data["folder"], payload=encode(data["body"]).decode())
            job = json.loads(result.stdout)
        except EvaluationRejected:
            with self._lock:
                if prior is None and self._pending.get(identity) is entry:
                    self._pending.pop(identity, None)
            raise
        except (EvaluationError, ValueError, subprocess.TimeoutExpired) as exc:
            try:
                job = self.lookup(identity)
            except (EvaluationError, ValueError, subprocess.TimeoutExpired):
                job = None
            if job is None:
                raise EvaluationError(f"submission uncertain; retain {ticket.path}: {exc}",
                                      request_id=identity) from exc
        try:
            self._match(job, identity, digest)
        except EvaluationConflict:
            with self._lock:
                if prior is None and self._pending.get(identity) is entry:
                    self._pending.pop(identity, None)
            raise
        with self._lock:
            self._pending[identity] = {"job_id": job["id"], "digest": digest}
            closing = self._closing
        if closing:
            self._cancel_job(job["id"])
            raise EvaluationError("evaluation cancelled while submitting", job_id=job["id"])
        return ticket

    def _wait_job(self, job_id):
        raw = self._call("bench", "wait", job_id, "--json", timeout=None, allow_failure=True)
        try:
            detail = json.loads(raw.stdout)
            if detail.get("job", {}).get("id") != job_id:
                raise ValueError((detail.get("error") or {}).get("message") or "mismatched evaluation result")
            if detail["job"].get("state") not in ("done", "cancelled"):
                raise ValueError("evaluation has not reached a terminal state")
            if any(t.get("state") != "done" for t in detail["trials"]):
                raise ValueError("evaluation trials have not finished")
            if any((t.get("outcome") or {}).get("cleanup") != "done" for t in detail["trials"]):
                raise ValueError("evaluation cleanup is not complete")
        except (ValueError, AttributeError, KeyError) as exc:
            raise EvaluationError(raw.stderr.strip() or str(exc), job_id=job_id) from exc
        with self._lock:
            self._pending = {k: v for k, v in self._pending.items() if v["job_id"] != job_id}
        return detail, raw.returncode

    def wait(self, ticket):
        data = ticket.read()
        digest = self._identity(data)
        job = self.lookup(data["request_id"])
        if job is None:
            raise EvaluationError("evaluation has not been acknowledged; submit the retained ticket")
        self._match(job, data["request_id"], digest)
        detail, code = self._wait_job(job["id"])
        for attempt in range(self.report_attempts):
            try:
                if attempt:
                    # Publication can race a rescore. Recheck cleanup only if the trials changed.
                    refreshed = self.job(job["id"])
                    if refreshed.get("job", {}).get("id") != job["id"]:
                        raise EvaluationError("mismatched evaluation result", job_id=job["id"])
                    if refreshed.get("trials") != detail["trials"] or refreshed["job"]["state"] == "running":
                        detail, code = self._wait_job(job["id"])
                    else:
                        detail = refreshed
                self._match(detail["job"], data["request_id"], digest)
                trials = detail["trials"]
                if (code or detail["job"].get("state") != "done" or not trials
                        or any(t["outcome"].get("evaluation") != "valid"
                               or t["outcome"].get("execution") not in ("succeeded", "skipped")
                               for t in trials)):
                    raise EvaluationError("benchmark evaluation did not produce valid completed trials",
                                          job_id=job["id"], detail=detail)
                if detail["job"].get("reportDue"):
                    raise EvaluationError("the report for the latest results is not published yet",
                                          job_id=job["id"], retryable=True)
                report, entries = self._published_report(job, detail, trials)
                break
            except EvaluationError as exc:
                if not exc.retryable or attempt == self.report_attempts - 1:
                    raise
                time.sleep(self.report_delay)
        from .results import EvaluationResult
        # Evidence follows the report's adopted Runs, so it matches the scores returned with it.
        return EvaluationResult({
            "schema": "orbit.evaluation-result/1", **detail, "report": report,
            "artifacts": self._report_artifacts(job["id"], report, entries),
            "cleanup": {"complete": True}, "context": data["context"]}, self)

    def result(self, job_id, *, report_revision=None):
        """One published report revision (default: the current one) with its evidence views.

        ``trials`` are that revision's adopted attempts and scorings (frozen verdict, verifier and
        cleanup), not the job's current trials, so every reader sees the same samples. Unlike
        ``wait``, this does not require every sample to be valid."""
        from .results import EvaluationResult, revision_trials
        selector = ["--latest"] if report_revision is None else ["--revision", str(report_revision)]
        report = json.loads(self._read("bench", "report", job_id, *selector, "--json").stdout)
        if report is None and report_revision is not None:
            raise EvaluationError(f"the job has no report revision {report_revision}", job_id=job_id)
        if report is None:
            raise EvaluationError("the job has no current report: it is running, being rescored "
                                  "or awaiting publication", job_id=job_id, retryable=True)
        if not isinstance(report, dict) or report.get("jobId") != job_id:
            raise EvaluationError("invalid benchmark report revision", job_id=job_id)
        job = self.job(job_id)["job"]
        samples, cursor = [], None
        body = {"job": job_id, "reportRevision": report["revision"],
                "include": ["artifacts", "verification"], "limit": 1000}
        while True:
            page = self.query_evidence({**body, **({"cursor": cursor} if cursor else {})})
            if page.get("reportRevision") != report["revision"]:
                raise EvaluationError("evidence page belongs to another report", job_id=job_id)
            samples.extend(page["samples"])
            cursor = page.get("nextCursor")
            if not cursor:
                break
        artifacts, seen = [], set()
        for sample in samples:
            for run in sample["evidence"]["artifacts"]["runs"]:
                if run["run"] not in seen:
                    seen.add(run["run"])
                    artifacts.append({"run_id": run["run"], "phase": run["phase"],
                                      "files": run["files"], "truncated": run["truncated"]})
        cleaned = report.get("deliverable") is not False and all(
            s.get("cleanup", "done") == "done" for s in samples if s["evaluation"] != "pending")
        return EvaluationResult({
            "schema": "orbit.evaluation-result/1", "job": job, "trials": revision_trials(samples, job_id),
            "report": report, "artifacts": artifacts, "cleanup": {"complete": cleaned},
            "context": None}, self)

    def query_evidence(self, body):
        """One page of a published revision's samples (``orbit evidence query``)."""
        raw = self._read("evidence", "query", "--input", "-", "--json", payload=json.dumps(body))
        return json.loads(raw.stdout)

    def _report_artifacts(self, job_id, report, entries=None):
        """File listings of the Runs the revision adopted, one query page at a time."""
        artifacts, seen, cursor = [], set(), None
        body = {"job": job_id, "reportRevision": report["revision"], "include": ["artifacts"],
                "limit": 1000}
        try:
            while True:
                page = self.query_evidence({**body, **({"cursor": cursor} if cursor else {})})
                for sample in page["samples"]:
                    for run in sample["evidence"]["artifacts"]["runs"]:
                        if run["run"] not in seen:
                            seen.add(run["run"])
                            artifacts.append({"run_id": run["run"], "phase": run["phase"],
                                              "files": run["files"], "truncated": run["truncated"]})
                cursor = page.get("nextCursor")
                if not cursor:
                    return artifacts
        except EvaluationError:
            if entries is None:
                raise
        # A daemon without evidence queries: list each adopted Run separately.
        artifacts, seen = [], set()
        for entry in entries.values():
            for phase in ("solve", "verify"):
                run_id = entry.get(f"{phase}RunId")
                if run_id and run_id not in seen:
                    seen.add(run_id)
                    files = json.loads(self._read("artifacts", run_id, "--json").stdout)
                    artifacts.append({"run_id": run_id, "phase": phase, "files": files["files"],
                                      "truncated": files.get("truncated", False)})
        return artifacts

    def _published_report(self, job, detail, trials):
        """The latest report, only when it covers exactly these results (else retryable)."""
        try:
            response = self._read("bench", "report", job["id"], "--latest", "--json")
        except EvaluationError as exc:
            if "unknown option '--latest'" not in str(exc):
                raise
            response = self._read("bench", "report", job["id"], "--json")
        report = json.loads(response.stdout)
        if isinstance(report, list):  # Older CLI returns the revision history.
            if any(not isinstance(r, dict) or not isinstance(r.get("revision"), int) for r in report):
                raise EvaluationError("invalid benchmark report revisions", job_id=job["id"])
            report = max(report, key=lambda r: r["revision"], default=None)
        if report is None:
            raise EvaluationError("benchmark has no sealed evaluation report yet", job_id=job["id"],
                                  retryable=True)
        if not isinstance(report, dict) or not isinstance(report.get("revision"), int):
            raise EvaluationError("invalid benchmark report revision", job_id=job["id"])
        if report.get("deliverable") is False:
            raise EvaluationError("benchmark report cleanup is not confirmed", job_id=job["id"], detail=detail)
        if report.get("jobId") != job["id"] or not report.get("official"):
            raise EvaluationError("benchmark must declare its official aggregation rule", job_id=job["id"])
        methods = report.get("methods")
        if not isinstance(methods, list) or not methods:
            raise EvaluationError("benchmark report has no method results", job_id=job["id"], detail=detail)
        expected_methods = {m["name"] for m in detail["job"]["spec"]["methods"]}
        if (any(not isinstance(m, dict) for m in methods) or len(methods) != len(expected_methods)
                or {m.get("method") for m in methods} != expected_methods):
            raise EvaluationError("benchmark report method coverage differs from the job", job_id=job["id"], detail=detail)
        entries = self._report_entries(job, detail, trials, report, methods)
        def finite(value):
            return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
        if any(not isinstance(m, dict) or not isinstance(m.get("official"), dict) or not finite(m["official"].get("value"))
               or m["official"].get("partial") or m.get("missing", 1) or m.get("invalid", 1) or m.get("unknown", 1)
               for m in methods):
            raise EvaluationError("benchmark report is incomplete", job_id=job["id"], detail=detail)
        return report, entries

    @staticmethod
    def _report_entries(job, detail, trials, report, methods):
        """Report entries matched one to one with the job's trials, each in its method's group.

        A report that names a trial twice, a trial the job does not have, or a trial under another
        method is not these results. A newer outcome (other adopted Runs or another verdict, as after
        a consolidation) without its report means the report is not published yet; an older report
        must not stand in for it."""
        method_of = {t.get("id"): t.get("method") for t in trials}
        entries = {}
        for m in methods:
            rows = m.get("entries")
            if not isinstance(rows, list) or any(not isinstance(e, dict) for e in rows):
                raise EvaluationError("benchmark report entries are malformed", job_id=job["id"], detail=detail)
            for e in rows:
                trial = e.get("trial")
                if trial in entries:
                    raise EvaluationError(f"benchmark report lists trial {trial} twice", job_id=job["id"], detail=detail)
                if trial not in method_of or method_of[trial] != m.get("method"):
                    raise EvaluationError(f"benchmark report lists {trial} outside its method in this job",
                                          job_id=job["id"], detail=detail)
                entries[trial] = e
        metric = report.get("metric")

        def value(outcome):
            if metric == "score":
                score, top = outcome.get("score"), outcome.get("maxScore")
                return None if score is None or not top or top <= 0 else 100 * score / top
            v = (outcome.get("metrics") or {}).get(metric)
            return v if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else None

        for trial in trials:
            entry = entries.get(trial.get("id"))
            outcome = trial.get("outcome") or {}
            if entry and any(entry.get(k) != trial.get(k) for k in ("task", "seed", "sampleRef") if k in entry):
                raise EvaluationError(f"benchmark report entry {trial.get('id')} names another sample",
                                      job_id=job["id"], detail=detail)
            current = value(outcome)
            verdict = (entry or {}).get("verdict")
            attempt = 1 + len(trial.get("priorAttempts") or [])
            scoring = 1 + len(trial.get("history") or [])
            if (not entry or entry.get("attempt", attempt) != attempt
                    or entry.get("scoring", scoring) != scoring
                    or entry.get("cleanup", "done") != outcome.get("cleanup")
                    or (verdict is not None and (
                        any(verdict.get(k) != outcome.get(k) for k in ("execution", "score", "maxScore"))
                        or (verdict.get("metrics") or {}) != (outcome.get("metrics") or {})))
                    or entry.get("solveRunId") != trial.get("solveRunId")
                    or entry.get("verifyRunId") != trial.get("verifyRunId")
                    or entry.get("evaluation") != outcome.get("evaluation")
                    or (entry.get("value") is None) != (current is None)
                    or (current is not None and abs(entry["value"] - current) > 1e-9)):
                raise EvaluationError("the report for the latest results is not published yet",
                                      job_id=job["id"], retryable=True)
        return entries

    def read_trajectory(self, run_id):
        """Read the adopted Run's ATIF, or None when no trajectory was recorded."""
        return json.loads(self._read("trajectory", "show", run_id, "--json").stdout)

    def read_artifact(self, run_id, path):
        return self._read("artifact", run_id, path).stdout

    def evaluate(self, body, *, context=None, request_id=None):
        ticket = self.prepare(body, context=context, request_id=request_id)
        try:
            return self.wait(self.submit(ticket))
        except EvaluationRejected:
            raise
        except BaseException:
            with self._lock:
                pending = ticket.read()["request_id"] in self._pending
            if pending:
                self.cancel(ticket)
            raise

    async def evaluate_async(self, body, *, context=None, request_id=None):
        task = asyncio.create_task(asyncio.to_thread(self.evaluate, body, context=context, request_id=request_id))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            try:
                await asyncio.to_thread(self.close)
            except EvaluationError:
                pass
            try:
                await task
            except EvaluationError:
                pass
            await asyncio.to_thread(self.close)
            raise

    def _cancel_job(self, job_id):
        self._call("bench", "cancel", job_id)
        self._wait_job(job_id)

    def cancel(self, ticket):
        data = ticket.read()
        digest = self._identity(data)
        job = self.lookup(data["request_id"])
        if job is None:
            raise EvaluationError(f"submission uncertain; retain {ticket.path}")
        self._match(job, data["request_id"], digest)
        self._cancel_job(job["id"])

    def close(self):
        with self._lock:
            self._closing = True
            pending = dict(self._pending)
        errors = []
        for identity, entry in pending.items():
            try:
                job_id = entry["job_id"]
                if job_id is None:
                    job = self.lookup(identity)
                    if job is None:
                        raise EvaluationError(f"submission {identity} is uncertain; retain its ticket")
                    self._match(job, identity, entry["digest"])
                    job_id = job["id"]
                self._cancel_job(job_id)
            except (EvaluationError, ValueError) as exc:
                errors.append(str(exc))
        if errors:
            raise EvaluationError("cleanup not confirmed: " + "; ".join(errors))

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
