"""Framework-neutral helpers over the public submission and published report."""
from copy import deepcopy
import hashlib

from .client import EvaluationError
from .protocol import encode


def evaluation_request(benchmark, harness, tasks, *, catalog, repetitions=1,
                       task_prompts=None, parent=None):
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
