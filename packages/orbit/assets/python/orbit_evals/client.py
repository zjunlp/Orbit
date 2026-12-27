"""Benchmark evaluation through Orbit's CLI and existing daemon-owned jobs."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, suppress
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from .checkpoint import (EvaluationConflict, EvaluationError, EvaluationRejected, Ticket,
                         check_scope, claim, fingerprint, save_acknowledgement)
from .protocol import encode

_MAX_SUBMISSION_BYTES = 1024 * 1024  # Input limit of orbit bench submit.


def _structured(body):
    return isinstance(body.get("workload"), dict) and "structure" in body["workload"]


def _agent_versions(body):
    methods = body.get("methods")
    if not isinstance(methods, (list, tuple)) or not all(isinstance(m, dict) for m in methods):
        return None
    if any("agentVersion" in m for m in methods):
        return [(m.get("name"), m.get("agent"), m.get("agentVersion")) for m in methods]
    return None


def _transient(status, message):
    if isinstance(status, int):
        return status in (408, 429) or status >= 500
    return message.removeprefix('orbit: ') in (
        'fetch failed', 'The operation was aborted due to timeout', 'This operation was aborted')


def _delivery(on_invalid, prefetch):
    if on_invalid not in ("raise", "return"):
        raise ValueError("on_invalid must be 'raise' or 'return'")
    fields = ("artifacts",) if prefetch is None else tuple(prefetch)
    if fields not in ((), ("artifacts",)):
        raise ValueError("prefetch must be empty or contain only 'artifacts'")
    return {"on_invalid": on_invalid, "artifacts": bool(fields)}


class _AsyncCall:
    """Handle cancellation before acknowledgement and during a blocking CLI wait."""

    def __init__(self):
        self.ticket = None
        self.cancelled = False
        self.stopped = False
        self.lock = threading.Lock()

    def stop(self, client):
        self.cancelled = True
        with self.lock:
            if self.ticket and not self.stopped and self.ticket.read()["request_id"] in client._pending:
                client.cancel(self.ticket)
                self.stopped = True


class EvaluationClient:
    # A report is published right after its trials end; wait this long for it before giving up.
    report_attempts, report_delay = 10, 3
    def __init__(self, *, work_root, orbit=None, folder="", on_timing=None):
        self.work_root = Path(work_root).resolve()
        self.work_root.mkdir(parents=True, exist_ok=True)
        if orbit is None:
            orbit = "orbit"
            if sys.prefix != sys.base_prefix and not shutil.which(orbit):
                orbit = shutil.which(str(Path(sys.prefix) / "bin" / orbit)) or orbit
        self.orbit = [str(orbit)] if isinstance(orbit, (str, Path)) else list(orbit)
        self.folder = folder
        self._pending = {}
        self._lock = threading.RLock()
        self._closing = False
        self.on_timing = on_timing
        self.timing_errors = 0

    @contextmanager
    def _timing(self, phase, *, job_id=None, request_id=None, run_id=None):
        observer = self.on_timing
        if observer is None:
            yield {}
            return
        event = {"phase": phase, "job_id": job_id, "request_id": request_id, "ok": False,
                 "started_at": datetime.now(timezone.utc).isoformat(timespec="milliseconds")}
        if run_id is not None:
            event["run_id"] = run_id
        start = time.monotonic()
        try:
            yield event
            event["ok"] = True
        finally:
            event["seconds"] = time.monotonic() - start
            try:
                observer(event)
            except Exception:
                # Observation must not cause a retry or mask the original evaluation failure.
                with self._lock:
                    self.timing_errors += 1

    @contextmanager
    def phase(self, phase, *, job_id=None, request_id=None):
        """Time framework-owned improvement or feedback alongside automatic SDK timings.

        The optional on_timing callback receives one dictionary per finished span on the
        calling thread (including async workers). Keep it fast and thread-safe. ok indicates
        that the span returned normally, independently of the score or evaluation validity.
        """
        if phase not in ("improve", "feedback"):
            raise ValueError("framework phase must be 'improve' or 'feedback'")
        identity = str(uuid.UUID(request_id)) if request_id is not None else None
        with self._timing(phase, job_id=job_id, request_id=identity):
            yield

    def _call(self, *args, payload=None, timeout=660, allow_failure=False):
        try:
            result = subprocess.run([*self.orbit, *args], input=payload, encoding="utf-8",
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
            retryable = _transient(status, message)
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

    def experiment_config(self, *jobs):
        """What the jobs ran with (benchmark, dataset versions, Agent releases) and how to rerun them."""
        return json.loads(self._read("bench", "export-config", *jobs, "--json").stdout)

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

    def _job_record(self, job_id):
        try:
            response = self._read("bench", "show", job_id, "--job-only", "--json")
        except EvaluationError as exc:
            if "unknown option '--job-only'" not in str(exc):
                raise
            return self.job(job_id)["job"]
        return json.loads(response.stdout)["job"]

    def timeline(self, job_id):
        """Read the job's current Run timings, including attempts outside an adopted revision."""
        data = json.loads(self._read("bench", "timeline", job_id, "--json").stdout)
        if (not isinstance(data, dict) or data.get("jobId") != job_id
                or not isinstance(data.get("runs"), list)):
            raise EvaluationError("invalid benchmark timeline", job_id=job_id)
        return data

    def check(self, body):
        """Resolve the current selection on the daemon without reserving a job."""
        if body.get("expectedBenchmarkContentDigest") or _structured(body) or _agent_versions(body):
            self._plan(body, self.folder)
        return json.loads(self._call("bench", "submit", "-", "--check", "--json",
                                     "--folder", self.folder, payload=encode(body).decode()).stdout)

    def _plan(self, body, folder, request_id=None):
        identity = [] if request_id is None else ["--request-id", request_id]
        plan = json.loads(self._call("bench", "submit", "-", "--plan", "--json",
                                    "--folder", folder, *identity, payload=encode(body).decode()).stdout)
        if (not isinstance(plan.get("body"), dict) or plan.get("folder") != folder
                or not re.fullmatch(r"sha256:[a-f0-9]{64}", plan.get("payloadDigest", ""))):
            raise EvaluationError("invalid benchmark plan; use the CLI packaged with this SDK")
        versions = _agent_versions(body)
        if versions and (
                not isinstance(plan.get("enforcedChecks"), list)
                or "bench.agentVersion" not in plan["enforcedChecks"]
                or _agent_versions(plan["body"]) != versions):
            raise EvaluationRejected("CLI cannot enforce agentVersion for each method; upgrade the CLI")
        if _structured(body) and (
                not isinstance(plan.get("enforcedChecks"), list)
                or "bench.schedulingStructure" not in plan["enforcedChecks"]
                or encode(plan["body"].get("workload")) != encode(body["workload"])):
            raise EvaluationRejected("CLI cannot enforce scheduling structure; upgrade the CLI")
        if body.get("expectedBenchmarkContentDigest") and (
                "bench.expectedBenchmarkContentDigest" not in plan.get("enforcedChecks", [])
                or plan["body"].get("expectedBenchmarkContentDigest") != body["expectedBenchmarkContentDigest"]):
            raise EvaluationError("CLI cannot enforce the benchmark content pin")
        if body.get("expectedIdentities") and (
                "bench.expectedIdentities" not in plan.get("enforcedChecks", [])
                or plan["body"].get("expectedIdentities") != body["expectedIdentities"]):
            raise EvaluationRejected("CLI cannot enforce the selected Harness identity; upgrade the CLI")
        return plan

    def _request(self, body, request_id, context):
        if body.get("requestId") is not None:
            raise ValueError("pass request_id separately from the benchmark submission")
        identity = str(uuid.uuid4() if request_id is None else uuid.UUID(request_id))
        with self._timing("plan", request_id=identity):
            plan = self._plan(body, self.folder, identity)
            # Replay sends the normalized body on stdin, with the request ID and folder as flags.
            size = len(encode(plan["body"]))
            if size > _MAX_SUBMISSION_BYTES:
                raise EvaluationRejected(
                    f"Benchmark submission is {size} bytes after applying defaults. "
                    f"Reduce the request to {_MAX_SUBMISSION_BYTES} bytes or less to replay it.")
        return {"schema": "orbit.evaluation-ticket/1", "request_id": identity,
                "body": plan["body"], "folder": self.folder,
                "payload_digest": plan["payloadDigest"], "context": context or {}}

    def prepare(self, body, *, request_id=None, context=None):
        data = self._request(body, request_id, context)
        directory = Path(tempfile.mkdtemp(prefix="evaluation-", dir=self.work_root))
        original = directory.lstat()
        fd = None
        try:
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            path = directory / "ticket.json"
            ticket = Ticket(path)
            if not os.path.samestat(original, os.fstat(fd)) or ticket.path != path:
                raise EvaluationConflict("ticket directory changed")
            ticket._save(data, create_in=fd)
            return ticket
        except BaseException:
            with suppress(OSError):
                if os.path.samestat(directory.lstat(), original):
                    directory.rmdir()
            raise
        finally:
            if fd is not None:
                os.close(fd)

    @staticmethod
    def _read_ticket(ticket):
        data = ticket.read()
        if data.get("schema") != "orbit.evaluation-ticket/1":
            raise EvaluationConflict("unsupported evaluation ticket")
        uuid.UUID(data["request_id"])
        return data

    def _identity(self, data, current=None):
        # A repeated evaluate() has already planned the request. Older tickets may need normalization.
        if (current is not None and current["folder"] == data["folder"]
                and encode(current["body"]) == encode(data["body"])):
            digest = current["payload_digest"]
        else:
            with self._timing("plan", request_id=data["request_id"]):
                digest = self._plan(data["body"], data["folder"], data["request_id"])["payloadDigest"]
        if data["payload_digest"] != digest:
            raise EvaluationConflict("evaluation ticket changed; prepare a new request identity")
        return digest

    def _match(self, job, identity, digest):
        submission = job.get("submission") or {}
        if not job.get("id") or submission.get("requestId") != identity:
            raise EvaluationError("mismatched evaluation acknowledgement", request_id=identity)
        if submission.get("payloadDigest") != digest:
            raise EvaluationConflict("request identity belongs to a different benchmark submission",
                                     request_id=identity)

    def lookup(self, request_id):
        return json.loads(self._read("bench", "submission", str(uuid.UUID(request_id)), "--json").stdout)["job"]

    def _lookup_ticket(self, data, digest):
        identity = data["request_id"]
        receipt = data.get("checkpoint") or data.get("acknowledgement", {})
        job = self.lookup(identity)
        if job is None:
            if "job_id" in receipt:
                raise EvaluationError("checkpoint Job is no longer available", job_id=receipt["job_id"])
            return None
        self._match(job, identity, digest)
        if receipt.get("job_id", job["id"]) != job["id"]:
            raise EvaluationConflict("checkpoint Job differs from the original acknowledgement")
        return job

    def _reconnect(self, ticket, data, job):
        identity, digest = data["request_id"], data["payload_digest"]
        save_acknowledgement(ticket, data, job)
        with self._lock:
            if self._closing:
                raise EvaluationError("evaluation client is closing")
            prior = self._pending.get(identity)
            if prior and (prior["digest"] != digest or prior["job_id"] not in (None, job["id"])):
                raise EvaluationConflict("pending request belongs to another evaluation")
            self._pending[identity] = {"job_id": job["id"], "digest": digest}

    def submit(self, ticket):
        with claim(ticket.path.parent, create=False):
            data = self._read_ticket(ticket)
            self._submit(ticket, data, self._identity(data))
        return ticket

    def _submit(self, ticket, data, digest):
        with self._timing("submit", request_id=data["request_id"]) as event:
            receipt = data.get("checkpoint") or data.get("acknowledgement", {})
            if "job_id" in receipt:
                job = self._lookup_ticket(data, digest)
                self._reconnect(ticket, data, job)
            else:
                job = self._acknowledge(ticket, data, digest)
            event["job_id"] = job["id"]
            return job

    def _acknowledge(self, ticket, data, digest):
        identity = data["request_id"]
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
            save_acknowledgement(ticket, data, job)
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
        return job

    def _wait_job(self, job_id):
        with self._timing("wait", job_id=job_id):
            return self._wait_cleanup(job_id)

    def _wait_cleanup(self, job_id):
        raw = self._call("bench", "wait", job_id, "--json", timeout=None, allow_failure=True)
        try:
            detail = json.loads(raw.stdout)
            if detail.get("job", {}).get("id") != job_id:
                error = detail.get("error") or {}
                message = error.get("message") or "mismatched evaluation result"
                if _transient(error.get("status"), message):
                    message += f"\nResume waiting with orbit bench wait {job_id}"
                raise ValueError(message)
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

    def wait(self, ticket, *, on_invalid="raise", prefetch=None):
        """Wait for the current report. Diagnostic mode never bypasses the cleanup barrier."""
        options = _delivery(on_invalid, prefetch)
        data = self._read_ticket(ticket)
        digest = self._identity(data)
        job = self._lookup_ticket(data, digest)
        if job is None:
            raise EvaluationError("evaluation has not been acknowledged; submit the retained ticket")
        return self._wait(data, job, options)

    def _wait(self, data, job, options, ticket=None):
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
                self._match(detail["job"], data["request_id"], data["payload_digest"])
                trials = detail["trials"]
                # CLI wait also exits 1 for a failed execution that the verifier scored validly.
                invalid = next((t for t in trials if t["outcome"].get("evaluation") != "valid"), None)
                failed = any(t["outcome"].get("execution") not in ("succeeded", "skipped") for t in trials)
                if (detail["job"].get("state") != "done" or not trials
                        or (code and not (code == 1 and (invalid or failed)))
                        or (invalid and options["on_invalid"] == "raise")):
                    if detail["job"].get("state") == "cancelled":
                        message = "benchmark evaluation was cancelled"
                    elif invalid:
                        outcome = invalid["outcome"]
                        reason = outcome.get("failure") or outcome.get("evaluation")
                        message = f"Trial {invalid['id']} ({invalid['task']}/{invalid['method']}) · {reason}"
                    else:
                        message = "benchmark evaluation did not produce valid completed trials"
                    raise EvaluationError(f"{message}\nInspect with orbit bench show {job['id']}",
                                          job_id=job["id"], detail=detail)
                if detail["job"].get("reportDue"):
                    raise EvaluationError("the report for the latest results is not published yet",
                                          job_id=job["id"], retryable=True)
                with self._timing("report", job_id=job["id"]):
                    report, entries, incomplete = self._published_report(job, detail, trials)
                check_scope(data, job, trials)
                if incomplete and options["on_invalid"] == "raise":
                    raise EvaluationError("benchmark report is incomplete", job_id=job["id"], detail=detail)
                break
            except EvaluationError as exc:
                if not exc.retryable or attempt == self.report_attempts - 1:
                    raise
                with self._timing("publication_wait", job_id=job["id"]):
                    time.sleep(self.report_delay)
        from .results import EvaluationResult
        reason = "invalid_trials" if invalid else "incomplete_report" if incomplete else None
        validity = {"valid": reason is None, "reason": reason}
        if ticket is not None:
            data["checkpoint"].update(revision=report["revision"], report_digest=fingerprint(report),
                                      validity=validity)
            ticket._save(data)
        result = EvaluationResult({
            "schema": "orbit.evaluation-result/1", **detail, "report": report, "validity": validity,
            "cleanup": {"complete": True}, "context": data["context"]}, self)
        if options["artifacts"]:
            result["artifacts"] = self._report_artifacts(result, entries if ticket is None else None)
        return result

    def result(self, job_id, *, report_revision=None, prefetch=None):
        """Inspect a published report even if incomplete. prefetch=() omits files and reviews."""
        return self._historical(job_id, report_revision, _delivery("return", prefetch))

    def _historical(self, job_id, revision, options, job=None, report_digest=None):
        from .results import EvaluationResult, revision_trials
        with self._timing("historical_report", job_id=job_id):
            report = self._historical_report(job_id, revision, report_digest)
            job = job if job is not None else self._job_record(job_id)
        result = EvaluationResult({
            "schema": "orbit.evaluation-result/1", "job": job, "report": report, "context": None}, self)
        listings = {} if options["artifacts"] else None
        if listings is not None:
            samples = result.samples(include=["artifacts", "verification"], page_size=1000)
        else:
            samples = ({**e, "method": m["method"], "evidence": {}}
                       for m in report["methods"] for e in m["entries"])
        trials = revision_trials(samples, job_id, listings)
        if listings is not None:
            result["artifacts"] = list(listings.values())
        result["trials"] = trials
        cleaned = report.get("deliverable") is not False and all(
            t["outcome"]["cleanup"] == "done" for t in result["trials"] if t["outcome"] is not None)
        result["cleanup"] = {"complete": cleaned}
        return result

    def _historical_report(self, job_id, revision, report_digest):
        selector = ["--latest"] if revision is None else ["--revision", str(revision)]
        report = json.loads(self._read("bench", "report", job_id, *selector, "--json").stdout)
        if report is None and revision is not None:
            raise EvaluationError(f"the job has no report revision {revision}", job_id=job_id)
        if report is None:
            raise EvaluationError("the job has no current report: it is running, being rescored "
                                  "or awaiting publication", job_id=job_id, retryable=True)
        if (not isinstance(report, dict) or report.get("jobId") != job_id
                or (revision is not None and report.get("revision") != revision)):
            raise EvaluationError("invalid benchmark report revision", job_id=job_id)
        if report_digest and report_digest != fingerprint(report):
            raise EvaluationConflict("the previously delivered report has changed", job_id=job_id)
        return report

    def query_evidence(self, body):
        """One page of a published revision's samples (``orbit evidence query``)."""
        with self._timing("evidence", job_id=body.get("job")):
            payload = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
            raw = self._read("evidence", "query", "--input", "-", "--json", payload=payload)
            return json.loads(raw.stdout)

    def _report_artifacts(self, result, entries):
        """Only an explicit unsupported-route error permits the legacy fallback."""
        from .results import add_artifacts
        listings = {}
        try:
            for sample in result.samples(include=["artifacts"], page_size=1000):
                add_artifacts(listings, sample)
            return list(listings.values())
        except EvaluationError as exc:
            if entries is None or not (str(exc) == "not found" or "unknown command 'evidence'" in str(exc)):
                raise
        # A daemon without evidence queries: list each adopted Run separately.
        artifacts, seen = [], set()
        for entry in entries.values():
            for phase in ("solve", "verify"):
                run_id = entry.get(f"{phase}RunId")
                if run_id and run_id not in seen:
                    seen.add(run_id)
                    with self._timing("artifacts", job_id=result.job_id, run_id=run_id):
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
        if any(not isinstance(m.get("official"), dict) or "value" not in m["official"] or
               (m["official"]["value"] is not None and not finite(m["official"]["value"]))
               for m in methods):
            raise EvaluationError("invalid official aggregate", job_id=job["id"], detail=detail)
        incomplete = any(m["official"]["value"] is None or m["official"].get("partial")
                         or m.get("missing", 1) or m.get("invalid", 1) or m.get("unknown", 1)
                         for m in methods)
        return report, entries, incomplete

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
        with self._timing("trajectory", run_id=run_id):
            return json.loads(self._read("trajectory", "show", run_id, "--json").stdout)

    def read_artifact(self, run_id, path):
        with self._timing("artifact", run_id=run_id):
            return self._read("artifact", run_id, path).stdout

    def evaluate(self, body, *, checkpoint=None, context=None, request_id=None,
                 on_invalid="raise", prefetch=None, intent=None):
        """Submit one measurement, or reopen the original Ticket at a stable checkpoint directory.

        on_invalid="return" delivers diagnostics for a finished, cleaned but invalid measurement.
        prefetch=() leaves artifacts out of the dictionary. Read evidence on demand via samples().
        """
        return self._evaluate(body, checkpoint=checkpoint, context=context, request_id=request_id,
                              on_invalid=on_invalid, prefetch=prefetch, intent=intent)

    def resume(self, checkpoint, *, intent=None):
        """Reconnect using the retained request, replaying the first checked revision if available."""
        return self._evaluate(None, checkpoint=checkpoint, intent=intent)

    def _evaluate(self, body, *, checkpoint=None, context=None, request_id=None, on_invalid="raise",
                  prefetch=None, intent=None, call=None):
        delivery = _delivery(on_invalid, prefetch)
        if checkpoint is None:
            if body is None or intent is not None:
                raise ValueError("resume and intent require a checkpoint directory")
            ticket = self.prepare(body, request_id=request_id, context=context)
            return self._execute(ticket, ticket.read(), delivery, call)

        with claim(checkpoint, create=body is not None) as ticket:
            if ticket.path.exists():
                data = self._read_ticket(ticket)
                receipt = data.get("checkpoint")
                if not receipt or (intent is not None and receipt["intent"] != fingerprint(intent)):
                    raise EvaluationConflict("checkpoint belongs to another evaluation intent")
                current = None
                if body is not None:
                    identity = data["request_id"] if request_id is None else request_id
                    current = self._request(body, identity, context)
                self._identity(data, current)
                if current is not None:
                    if (current["payload_digest"] != data["payload_digest"]
                            or current["request_id"] != data["request_id"]
                            or fingerprint(current["context"]) != fingerprint(data["context"])
                            or receipt["intent"] != fingerprint(intent)
                            or receipt["delivery"] != delivery):
                        raise EvaluationConflict("checkpoint belongs to a different evaluation")
            else:
                if body is None:
                    raise EvaluationError(f"no evaluation checkpoint at {ticket.path}")
                data = self._request(body, request_id, context)
                receipt = data["checkpoint"] = {"delivery": delivery, "intent": fingerprint(intent)}
                ticket._save(data)
            return self._execute(ticket, data, receipt["delivery"], call)

    def _execute(self, ticket, data, delivery, call):
        receipt = data.get("checkpoint")
        identity, digest = data["request_id"], data["payload_digest"]
        job = None
        if receipt and receipt.get("rejected"):
            raise EvaluationRejected("this submission was rejected; use a new checkpoint")
        if receipt and (receipt.get("sent") or "job_id" in receipt):
            job = self._lookup_ticket(data, digest)
            if job is None:
                raise EvaluationError(f"submission uncertain; retain {ticket.path} and explicitly retry "
                                      "submit(ticket) only if appropriate", request_id=identity)
            if "revision" in receipt:
                result = self._historical(job["id"], receipt["revision"], delivery, job,
                                          receipt["report_digest"])
                check_scope(data, job, result["trials"])
                result.update(context=data["context"], validity=receipt["validity"])
                return result

        if call:
            call.ticket = ticket
            if call.cancelled:
                raise EvaluationError("evaluation cancelled before submission")
        try:
            if job is None:
                if receipt is not None:
                    receipt["sent"] = True
                    ticket._save(data)
                try:
                    job = self._submit(ticket, data, digest)
                except EvaluationRejected:
                    if receipt is not None:
                        receipt["rejected"] = True
                        ticket._save(data)
                    raise
            else:
                self._reconnect(ticket, data, job)
            if call and call.cancelled:
                call.stop(self)
                raise EvaluationError("evaluation cancelled while submitting", job_id=job["id"])
            return self._wait(data, job, delivery, ticket if receipt is not None else None)
        except EvaluationError as exc:
            exc.ticket = ticket
            raise
        finally:
            # A lost controller is not a cancellation request. Leave the Ticket reconnectable.
            with self._lock:
                if self._pending.get(identity, {}).get("digest") == digest:
                    self._pending.pop(identity, None)

    async def evaluate_async(self, body, **options):
        return await self._async(body, **options)

    async def resume_async(self, checkpoint, *, intent=None):
        return await self._async(None, checkpoint=checkpoint, intent=intent)

    async def _async(self, body, **options):
        call = _AsyncCall()
        task = asyncio.create_task(asyncio.to_thread(self._evaluate, body, call=call, **options))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            try:
                # All default workers may be waiting on the jobs we need to cancel.
                with ThreadPoolExecutor(max_workers=1) as control:
                    await asyncio.get_running_loop().run_in_executor(control, call.stop, self)
            except EvaluationError:
                # The submission may not yet be acknowledged. _execute checks again after submit.
                if call.ticket and self._pending.get(call.ticket.read()["request_id"], {}).get("job_id"):
                    raise
            try:
                await task
            except EvaluationError:
                pass
            raise

    def _cancel_job(self, job_id):
        self._call("bench", "cancel", job_id)
        self._wait_job(job_id)

    def cancel(self, ticket):
        data = self._read_ticket(ticket)
        digest = self._identity(data)
        job = self._lookup_ticket(data, digest)
        if job is None:
            raise EvaluationError(f"submission uncertain; retain {ticket.path}")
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
