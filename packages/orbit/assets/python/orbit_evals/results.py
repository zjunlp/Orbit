"""Scores and evidence of one published report revision, read from Orbit on demand."""
import json
from pathlib import Path
import tempfile
from unicodedata import category

from .client import EvaluationError

EVIDENCE_KINDS = ("agent_trajectory", "environment_trajectory", "solve_feedback", "artifacts", "verification", "usage")
_SOURCES = {"agent": "agent_trajectory", "environment": "environment_trajectory"}
_DELIVERED = ("available", "truncated")


def _task_line(task):
    # The CLI splits on LF and applies JavaScript trim() to each task ID.
    if not isinstance(task, str) or not task or "\n" in task or any(
            c in "\t\v\f\r\ufeff" or category(c).startswith("Z") for c in (task[0], task[-1])):
        raise ValueError("export task IDs must be nonempty strings without newlines or surrounding whitespace")
    return task + "\n"


def _page_progress(page, cursor, totals, received, position):
    """Validate a whole page before yielding it. Filtered report positions can have gaps."""
    counts = page.get("counts")
    rows = page.get("samples")
    if not isinstance(counts, dict) or not isinstance(rows, list) or "nextCursor" not in page:
        raise EvaluationError("invalid evidence page", job_id=page["job"])
    planned, matched = counts.get("planned"), counts.get("matched")
    if (type(planned) is not int or type(matched) is not int or not 0 <= matched <= planned
            or (totals is not None and totals != (planned, matched))):
        raise EvaluationError("inconsistent evidence counts", job_id=page["job"])
    received += len(rows)
    more = page["nextCursor"]
    if more is None:
        if received != matched:
            raise EvaluationError("incomplete evidence selection", job_id=page["job"])
    elif received >= matched or not rows or not isinstance(more, str) or not more or more == cursor:
        raise EvaluationError("invalid evidence continuation", job_id=page["job"])
    for row in rows:
        current = row.get("position") if isinstance(row, dict) else None
        if type(current) is not int or not position < current < planned:
            raise EvaluationError("invalid evidence sample order", job_id=page["job"])
        position = current
    return (planned, matched), received, position


class EvaluationResult(dict):
    """The ``orbit.evaluation-result/1`` dictionary, with queries bound to its job and revision.

    Every query reads the same published revision in report order, so retries, rescoring and later
    revisions never mix in. Selections combine ``tasks``, ``methods``, ``trials``, ``samples``,
    ``valid_only`` and ``outcome`` ("pass": valid full score; "fail": valid, below full score;
    invalid or unscored samples are in neither). Missing evidence is reported, never replaced.
    """

    def __init__(self, data, client):
        super().__init__(data)
        self._client = client

    @property
    def job_id(self):
        return self["job"]["id"]

    @property
    def report_revision(self):
        return self["report"]["revision"]

    @property
    def scores(self):
        """Every sample of the revision: score, verdict, validity and pass/fail, without evidence."""
        return list(self.samples())

    def samples(self, *, include=(), content=False, format="atif", reasoning="summary",
                sensitive_text="reject", page_size=None, **selection):
        """Iterate selected samples page by page, each with the requested evidence kinds."""
        include = tuple(include)
        unknown = set(include) - set(EVIDENCE_KINDS)
        if unknown:
            raise ValueError(f"unknown evidence kinds: {sorted(unknown)}")
        selected = self._selection(**selection)
        if selected is None:
            return
        body = {**selected, "include": list(include), "content": content,
                "format": format, "reasoning": reasoning, "sensitiveText": sensitive_text}
        if page_size is not None or not content:
            body["limit"] = 1000 if page_size is None else page_size
        cursor = totals = None
        received, position = 0, -1
        while True:
            page = self._client.query_evidence({**body, **({"cursor": cursor} if cursor else {})})
            if (not isinstance(page, dict) or page.get("job") != self.job_id
                    or page.get("reportRevision") != self.report_revision):
                raise EvaluationError("evidence page belongs to another report", job_id=self.job_id)
            totals, received, position = _page_progress(page, cursor, totals, received, position)
            yield from page["samples"]
            cursor = page["nextCursor"]
            del page  # Release inline evidence before decoding the next page.
            if not cursor:
                return

    def trajectories(self, *, source="agent", format="atif", reasoning="summary",
                     sensitive_text="reject", strict=False, **selection):
        """Iterate selected samples with their Agent or environment trajectories inline.

        Each item is the sample with ``status`` and ``trajectory`` (Agent: an ATIF document or Chat
        rows; environment: a list of traces). With ``strict``, an undeliverable one raises.
        """
        kind = _SOURCES.get(source)
        if kind is None:
            raise ValueError("source must be 'agent' or 'environment'")
        for sample in self.samples(include=[kind], content=True, format=format, reasoning=reasoning,
                                   sensitive_text=sensitive_text, **selection):
            item = sample["evidence"][kind]
            if strict and item["status"] not in _DELIVERED:
                raise EvaluationError(
                    f"{source} trajectory of {sample['trial']} is {item['status']}: {item.get('reason', '')}",
                    job_id=self.job_id)
            trajectory = item.get("content") if source == "agent" else [
                f for f in item["files"] if "content" in f]
            yield {**sample, "status": item["status"], "trajectory": trajectory}

    def evidence(self, *, include=EVIDENCE_KINDS, content=False, **selection):
        """The selected samples with evidence references (and inline trajectories with content)."""
        return list(self.samples(include=include, content=content, **selection))

    def export(self, output, *, include=("agent_trajectory",), format="atif", reasoning="summary",
               sensitive_text="reject", **selection):
        """Write the selected samples as a package on the daemon host (``output``: a new directory).

        ``include`` takes ``agent_trajectory`` (ATIF files or Chat JSONL), ``scores`` and the other
        evidence kinds (``samples.jsonl`` rows). Returns the export receipt."""
        s = self._selection(**selection)
        if s is None:
            raise ValueError("cannot export an empty selection")
        if s["trials"] or s["samples"]:
            raise ValueError("exports select by tasks, methods, valid_only and outcome")
        include = tuple(include)
        unknown = set(include) - {"scores", *EVIDENCE_KINDS}
        if not include or unknown:
            raise ValueError(f"unknown or empty export contents: {sorted(unknown)}")
        args = ["trajectory", "export", "--job", self.job_id, "--report", str(self.report_revision),
                "--format", format, "--reasoning", reasoning, "--sensitive-text", sensitive_text,
                "--out", str(output), "--json"]
        for kind in include:
            args += ["--include", kind]
        for method in s["methods"]:
            args += ["--method", method]
        if s["validOnly"]:
            args.append("--valid-only")
        if s.get("outcome"):
            args += ["--outcome", s["outcome"]]
        if not s["tasks"]:
            return json.loads(self._client._call(*args).stdout)
        with tempfile.TemporaryDirectory(dir=self._client.work_root) as directory:
            tasks = Path(directory) / "tasks.txt"
            tasks.write_text("".join(_task_line(task) for task in s["tasks"]), encoding="utf-8")
            return json.loads(self._client._call(*args, "--tasks-file", str(tasks)).stdout)

    def _selection(self, *, tasks=None, methods=None, trials=None, samples=None, valid_only=False,
                   outcome=None):
        if outcome not in (None, "pass", "fail"):
            raise ValueError("outcome must be 'pass', 'fail' or None")
        body = {"job": self.job_id, "reportRevision": self.report_revision, "validOnly": bool(valid_only)}
        for name, value in (("tasks", tasks), ("methods", methods), ("trials", trials),
                            ("samples", samples)):
            if isinstance(value, str):
                raise ValueError(f"{name} must be a sequence of IDs")
            body[name] = [] if value is None else list(value)
            # D4 wire filters use [] for unrestricted. Explicitly selecting nothing must stay empty.
            if value is not None and not body[name]:
                return None
        if outcome:
            body["outcome"] = outcome
        return body


def add_artifacts(listings, sample):
    for run in sample["evidence"]["artifacts"]["runs"]:
        if run["run"] not in listings:
            listings[run["run"]] = {"run_id": run["run"], "phase": run["phase"],
                                    "files": run["files"], "truncated": run["truncated"]}


def revision_trials(samples, job_id, listings=None):
    """Trial views of one report revision from its query rows: the adopted attempt and scoring.

    Revisions written before verdicts were frozen did not record raw scores; those stay None."""
    trials = []
    for s in samples:
        if listings is not None:
            add_artifacts(listings, s)
        verdict = s.get("verdict") or {}
        verification = s["evidence"].get("verification") or {}
        cleanup = {"missing": "failed"}.get(s.get("cleanup"), s.get("cleanup", "done"))
        outcome = None if s["evaluation"] == "pending" else {
            "execution": verdict.get("execution"), "evaluation": s["evaluation"],
            "score": verdict.get("score"), "maxScore": verdict.get("maxScore"),
            "metrics": dict(verdict.get("metrics") or {}), "cleanup": cleanup, "issues": [],
            "review": verification.get("review"),
            **({"failure": s["failure"]} if s.get("failure") else {})}
        identity = {"sampleRef": s["sampleRef"]} if "sampleRef" in s else {"seed": s.get("seed")}
        trials.append({
            "id": s["trial"], "jobId": job_id, "task": s["task"], "method": s["method"], **identity,
            "state": "pending" if outcome is None else "done",
            "solveRunId": s["solveRunId"], "verifyRunId": s["verifyRunId"],
            **{k: s[k] for k in ("attempt", "scoring") if k in s},
            "verification": ({"by": verification["by"], "environment": verification["environment"]}
                             if "by" in verification else None),
            "outcome": outcome})
    return trials
