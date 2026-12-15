"""Project one report revision into FlashRSI feedback, preserving benchmark units."""

import json
import math

from orbit_evals import EvaluationError, evaluation_metric, feedback_samples

NATIVE_FILE = "flashrsi-trajectories.json"


def scoring(catalog, scale):
    """FlashRSI averages its per-task metric and expects higher values to be better."""
    rule = catalog.get("official") or {}
    if rule.get("unit") not in {"task", "sample"}:
        raise ValueError("FlashRSI requires an official task or sample mean")
    metric = evaluation_metric(catalog)
    name = metric["name"]
    if name != "score" and not any(m["name"] == name for m in catalog.get("metrics", ())):
        raise ValueError("unknown official metric")
    if metric["direction"] != "maximize":
        raise ValueError("FlashRSI requires a higher-is-better metric")
    if scale == "native":
        return name, None
    if scale != "unit":
        raise ValueError("score_scale must be 'native' or 'unit'")
    bounds = (
        [0, 100]
        if name == "score"
        else next((m.get("range") for m in catalog.get("metrics", ()) if m["name"] == name), None)
    )
    if not bounds or len(bounds) != 2 or not bounds[0] < bounds[1]:
        raise ValueError("unit scaling requires a declared metric range")
    return name, tuple(bounds)


def _native(item, snapshot_id, task):
    if item.get("status") != "available":
        raise EvaluationError(f"native feedback for {task} is {item.get('status', 'missing')}")
    try:
        record = json.loads(item["content"])
        if (
            record["schema"] != "orbit.flashrsi-trajectories/1"
            or record["snapshot_id"] != snapshot_id
        ):
            raise EvaluationError("solver trajectory belongs to a different candidate")
        raw = record["trajectories"][task]
        if raw["status"] != "finished":
            raise EvaluationError(f"FlashRSI Target failed for {task}")
        return {
            "status": raw["status"],
            "output": raw["output"],
            "messages": raw.get("messages", ()),
            "usage": raw.get("usage", {}),
            "error_message": raw.get("error_message"),
        }
    except (KeyError, TypeError, json.JSONDecodeError) as exc:
        raise EvaluationError(f"invalid native feedback for {task}") from exc


def _cli(evidence):
    trace = evidence["agent_trajectory"]
    delivered = trace["pinned"] and trace["status"] in {"available", "truncated"}
    atif = trace.get("content") if delivered else None
    usage = evidence["usage"]
    tokens = usage.get("tokens") or {}
    # ATIF input already includes cache hits and writes. Shared costs have no per-task split.
    counts = {}
    if (
        usage["complete"]
        and len(usage["tasks"]) == 1
        and tokens.get("input") is not None
        and tokens.get("output") is not None
    ):
        counts = {"input_tokens": tokens["input"], "output_tokens": tokens["output"]}
    return {
        "usage": counts,
        "messages": [
            {
                "type": "OrbitTrajectory",
                "atif": atif,
                "available": atif is not None,
                "status": trace["status"],
                "pinned": trace["pinned"],
                "shared": trace.get("shared", False),
            }
        ],
    }


def project(tasks, result, method, metric, bounds, native_snapshot_id):
    """Return FlashRSI constructor inputs in request order. Never expose verifier files."""
    kind = "solve_feedback" if native_snapshot_id else "agent_trajectory"
    official = result["report"]["methods"][0]["official"]
    requested = {t.task_id: t for t in tasks}
    projected, raw_scores = {}, []
    for row in feedback_samples(result, method=method, include=(kind, "verification", "usage")):
        task = requested.pop(row["task"], None)
        if task is None:
            raise EvaluationError("unexpected or repeated task in FlashRSI feedback")
        if row["metric"] != metric or row["evaluation"] != "valid" or row["value"] is None:
            raise EvaluationError("invalid evaluation cannot become FlashRSI fitness")
        raw_scores.append(row["value"])
        evidence = row["evidence"]
        if native_snapshot_id:
            raw = _native(evidence[kind], native_snapshot_id, task.task_id)
        else:
            raw = _cli(evidence)
        value = row["value"]
        if bounds:
            low, high = bounds
            if not low <= value <= high:
                raise EvaluationError("official score falls outside its declared range")
            value = (value - low) / (high - low)
        receipt = {
            "type": "OrbitEvaluation",
            "job_id": row["job"],
            "report_revision": row["reportRevision"],
            "trial_id": row["trial"],
            "attempt": row.get("attempt"),
            "scoring": row.get("scoring"),
            "solve_run_id": row["solveRunId"],
            "verify_run_id": row["verifyRunId"],
            "method": row["method"],
            "identity": row["identity"],
            "verification": row["verification"],
            "benchmark_digest": task.metadata["orbit_benchmark_digest"],
            "benchmark_content_digest": row["benchmarkContentDigest"],
            "official": official,
            "metric": metric,
            "value": row["value"],
            "unit_range": bounds,
        }
        raw["messages"] = (*raw.get("messages", ()), receipt)
        raw["metrics"] = {**(row["outcome"].get("metrics") or {}), metric: value}
        projected[task.task_id] = {"task": task, **raw}

    if requested:
        raise EvaluationError("evaluation must return exactly one trial per requested task")
    mean = math.fsum(raw_scores) / len(raw_scores)
    if (
        not official
        or official.get("partial")
        or official.get("value") is None
        or not math.isclose(mean, official["value"], rel_tol=1e-9, abs_tol=1e-9)
    ):
        raise EvaluationError(
            "FlashRSI mean fitness does not match the benchmark official aggregate"
        )
    return (projected[t.task_id] for t in tasks)
