"""Framework-neutral helpers over the public submission and published report."""
from copy import deepcopy
import hashlib
import math

from .client import EvaluationError
from .protocol import encode


def evaluation_request(benchmark, harness, tasks, *, catalog, repetitions=1,
                       task_prompts=None, parent=None, workload=None):
    """Build one method's evaluation from a Method or load_harness() selection."""
    if isinstance(tasks, str):
        raise ValueError("tasks must be a sequence of task IDs")
    tasks = list(tasks)
    if not tasks or len(set(tasks)) != len(tasks):
        raise ValueError("select one or more unique task IDs")
    if type(repetitions) is not int or repetitions < 1:
        raise ValueError("repetitions must be a positive integer")
    public = {task["id"]: task for task in catalog["tasks"] if task.get("supported", True)}
    if not set(tasks).issubset(public):
        raise ValueError("unknown or unsupported task in the pinned catalog")
    selection = deepcopy(harness) if "methods" in harness else {"methods": [deepcopy(harness)]}
    if set(selection) - {"methods", "expectedIdentities"} or len(selection["methods"]) != 1:
        raise ValueError("select one Harness, optionally with its expected identity")
    method = selection["methods"][0]
    name = method["name"]
    if catalog.get("checkedMethod", method["agent"]) != method["agent"]:
        raise ValueError("catalog was checked for a different Agent")
    if "expectedIdentities" in selection and set(selection["expectedIdentities"]) != {name}:
        raise ValueError("identity must name the selected Harness")
    body = {**selection, "benchmark": benchmark, "tasks": tasks, "seeds": repetitions,
            "expectedBenchmarkDigest": catalog["benchmarkDigest"]}
    if catalog.get("benchmarkContentDigest"):
        body["expectedBenchmarkContentDigest"] = catalog["benchmarkContentDigest"]
    if parent is not None:
        body["lineage"] = {name: {"parentRef": deepcopy(parent)}}
    if workload is not None:
        body["workload"] = deepcopy(workload)
    if task_prompts is not None:
        if set(task_prompts) != set(tasks) or method.get("candidate", {}).get("inputKind") != "text":
            raise ValueError("supply one prompt per selected task for a text candidate")
        prompts = {}
        for task in tasks:
            original = (public[task].get("public") or {}).get("prompt")
            selected = task_prompts[task]
            if not isinstance(original, str) or not isinstance(selected, str):
                raise ValueError("both public and selected prompts must be text")
            prompts[task] = {"originalDigest": "sha256:" + hashlib.sha256(encode(original)).hexdigest()}
            if selected != original:
                prompts[task]["selected"] = selected
        body["taskPrompts"] = prompts
    return body


def evaluation_samples(result, *, method=None):
    """Return the chosen method's samples in report order, including adopted evidence references."""
    if result.get("cleanup", {}).get("complete") is not True:
        raise EvaluationError("evaluation cleanup must complete before reading feedback")
    report = result["report"]
    methods = [m for m in report["methods"] if method is None or m["method"] == method]
    if len(methods) != 1:
        raise EvaluationError("select one method in the published report")
    chosen = methods[0]
    name = chosen["method"]
    job = result["job"]
    identity = job.get("revisions", {}).get(name, {}).get("identity")
    trials = {t["id"]: t for t in result["trials"]}
    artifacts = {a["run_id"]: a for a in result.get("artifacts", [])}
    rows, seen = [], set()
    for entry in chosen["entries"]:
        trial = trials.get(entry["trial"])
        if (not trial or entry["trial"] in seen or trial["method"] != name or
                any(entry.get(k) != trial.get(k) for k in
                    ("task", "seed", "sampleRef", "solveRunId", "verifyRunId"))):
            raise EvaluationError("sample differs from the adopted trial in the published report")
        seen.add(entry["trial"])
        runs = dict.fromkeys([entry.get("solveRunId"), entry.get("verifyRunId")])
        rows.append({**entry, "job": job["id"], "method": name, "identity": identity,
                     "reportRevision": report["revision"], "metric": report["metric"],
                     "verification": trial.get("verification"),
                     "benchmarkContentDigest": (job.get("benchmarkContent") or {}).get("digest"),
                     "outcome": trial["outcome"],
                     "artifacts": [artifacts[run] for run in runs if run in artifacts]})
    if seen != {t["id"] for t in trials.values() if t["method"] == name}:
        raise EvaluationError("published report does not cover all selected trials")
    return rows


def evaluation_metric(catalog):
    """The benchmark's official target, falling back to its primary metric."""
    metrics = catalog.get("metrics") or []
    primary = next((m["name"] for m in metrics if m.get("primary")), "score")
    name = (catalog.get("official") or {}).get("metric") or primary
    spec = next((m for m in metrics if m["name"] == name), {})
    return {"name": name, "direction": "maximize" if spec.get("higherIsBetter", True) else "minimize"}


def _number(value):
    if value is not None and (type(value) not in (int, float) or not math.isfinite(value)):
        raise EvaluationError("metric must be a finite number")
    return value


def _metric_value(row, primary, target):
    if row["evaluation"] != "valid":
        return None
    if target == primary:
        return _number(row["value"])
    verdict = row.get("verdict") or {}
    if target == "score":
        score, maximum = _number(verdict.get("score")), _number(verdict.get("maxScore"))
        return _number(100 * score / maximum) if score is not None and maximum and maximum > 0 else None
    return _number((verdict.get("metrics") or {}).get(target))


def feedback_samples(result, *, method=None, include=()):
    """Stream one method's revision-bound feedback, in the official metric's original units.

    The primary metric remains available as primaryValue. Only requested evidence is delivered.
    A missing score is never treated as a zero. Consume the whole iterator before promotion.
    """
    if result.get("cleanup", {}).get("complete") is not True:
        raise EvaluationError("evaluation cleanup must complete before reading feedback")
    report, job = result["report"], result["job"]
    methods = [m for m in report["methods"] if method is None or m["method"] == method]
    if len(methods) != 1:
        raise EvaluationError("select one method in the published report")
    selected = methods[0]
    name = selected["method"]
    target = (report.get("official") or {}).get("metric") or report["metric"]
    identity = job.get("revisions", {}).get(name, {}).get("identity")
    entries = {e["trial"]: e for e in selected["entries"]}
    if len(entries) != len(selected["entries"]):
        raise EvaluationError("duplicate trial in published report")
    include = tuple(include)
    inline = bool(set(include) & {"solve_feedback", "agent_trajectory", "environment_trajectory"})
    for row in result.samples(methods=[name], include=include, content=inline):
        entry = entries.pop(row["trial"], None)
        if (not entry or row["method"] != name or
                any(entry.get(k) != row.get(k) for k in ("task", "seed", "sampleRef", "solveRunId",
                    "verifyRunId", "attempt", "scoring", "evaluation", "verdict", "value"))):
            raise EvaluationError("feedback does not match the published sample")
        proof = row["evidence"].get("verification") or {}
        verification = ({"by": proof["by"], "environment": proof["environment"]}
                        if proof.get("by") else None)
        yield {**row, "job": job["id"], "identity": identity, "reportRevision": report["revision"],
               "benchmarkContentDigest": (job.get("benchmarkContent") or {}).get("digest"),
               "metric": target, "primaryValue": row["value"], "verification": verification,
               "value": _metric_value(row, report["metric"], target),
               "outcome": {**(row.get("verdict") or {}), "evaluation": row["evaluation"]},
               "artifacts": row["evidence"].get("artifacts", {}).get("runs", [])}
    if entries:
        raise EvaluationError("missing feedback for published samples")
