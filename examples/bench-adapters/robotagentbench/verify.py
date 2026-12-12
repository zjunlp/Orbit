"""CPU verification of original owner receipts and service-signed evidence."""
import hashlib
import json
import math
import os
from pathlib import Path
import sys


def receipt_valid(plan, episode, receipts, closure):
    from robotagentbench.model_examples.native_receipts import verify as verify_receipts
    from robotagentbench.simulation.shutdown import shutdown_succeeded
    if receipts["native_output"] != plan["nativeOutput"]:
        return False
    task = plan["nativeTask"]
    if task in ("openend", "task_discovery"):
        report = receipts["files"]["native_report.json"]
        result = report["task_result"]
        # OpenEndControlSession and DiscoverySession put the task name on
        # the outer report only. Keep both identities and all closure checks.
        return (set(receipts) == {"native_output", "files"} and set(receipts["files"]) == {"native_report.json"}
                and closure["closed_ack"] is True and type(closure["transport_exit_code"]) is int
                and closure["transport_exit_code"] == 0 and shutdown_succeeded(report)
                and report.get("cleanup_errors") == [] and not any(report.get(k) for k in ("error", "cleanup_error", "traceback"))
                and report.get("task_name") == task and result.get("task_name", task) == task
                and isinstance(episode, str) and bool(episode) and result.get("episode_id") == episode)
    return verify_receipts(plan.get("family", "room"), task, episode, receipts, closed_ack=closure["closed_ack"],
                           worker_exit_code=closure["transport_exit_code"])


def ratio(total, maximum):
    if (type(total) not in (int, float) or type(maximum) not in (int, float)
            or not math.isfinite(total) or not math.isfinite(maximum)
            or maximum <= 0 or not 0 <= total <= maximum):
        raise ValueError("Original terminal score has no trustworthy native denominator")
    return total / maximum


def receipt_result(plan, receipts):
    files = receipts["files"]
    family = plan.get("family", "room")
    if family == "cloth":
        return files["formal_owner_report.json"]["final_result"]
    report = files["native_report.json"]
    if family == "atomic_coffee":
        return report["result"]
    if family == "failure_recovery" and plan["nativeTask"] not in (
            "failure_recovery_shelf_drink", "failure_recovery_coffee_bag"):
        return report["closed_result"]
    return report["task_result"]


def native_score(owner, task="", family="room"):
    if family == "atomic_coffee" or task in ("failure_recovery_shelf_drink", "failure_recovery_coffee_bag"):
        evaluation = owner["source_evaluation" if family == "atomic_coffee" else "evaluation"]
        if (owner["status"] != "completed" or owner["evaluation_valid"] is not True
                or type(owner["success"]) is not bool or evaluation.get("reason") == "client_closed"
                or evaluation["valid"] is not True or evaluation["finalized"] is not True):
            raise ValueError("Incomplete dedicated owner evaluation")
        return ratio(owner["score"], owner["maximum_score"]), owner["success"]
    if (not isinstance(owner, dict) or owner.get("status") != "finished"
            or owner.get("evaluation_valid", True) is not True
            or owner.get("termination_reason") == "client_closed"):
        raise ValueError("Native episode is incomplete, abandoned or invalid")
    success = owner.get("success")
    if task != "openend" and type(success) is not bool:
        raise ValueError("Missing native success verdict")
    if family == "room" and (task in ("openend", "task_discovery") or task.startswith("long_task_")):
        if owner.get("evaluation_valid") is not True:
            raise ValueError("Missing room validity")
        if task == "task_discovery":
            d = owner["discovery"]
            n, hits = d["target_object_count"], d["contacted_target_count"]
            budget = d["touch_budget"]
            if (d["rule_version"] != "robotagentbench.task_discovery.object_coverage_budget.v2"
                    or d["episode_id"] != owner["episode_id"] or d["status"] != "completed"
                    or d["evaluation_valid"] is not True or d["success"] is not success
                    or type(n) is not int or type(hits) is not int or d["maximum_score"] != n
                    or d["score"] != hits or d["coverage"] != ratio(hits, n)
                    or success != (hits == n) or d["unmapped_collider_count"] != 0
                    or budget["limit"] != n + 2 or budget["used"] != hits + d["wrong_object_count"]
                    or not hits <= budget["used"] <= n + 2):
                raise ValueError("Invalid native discovery coverage or contact budget")
            return d["coverage"], success
        if task != "openend":
            completion = owner["long_completion"]
            if completion["available"] is not True or completion["success"] is not success:
                raise ValueError("Missing native long-task completion evidence")
        outcome = owner["native_outcome"]
        rows = list(outcome["scoreboard"].values())
        for row in rows:
            ratio(row["score"], row["maximum_score"])
        total = math.fsum(row["score"] for row in rows)
        if outcome["total_score"] != total:
            raise ValueError("Native terminal total differs from settled component scores")
        maximum = math.fsum(row["maximum_score"] for row in rows)
        # OpenEnd has no aggregate success predicate.
        return ratio(total, maximum), None if task == "openend" else success
    scores = owner["scores"]
    return ratio(scores["total"], scores["maximum"]), success


def verify(root):
    from evidence_helpers import verify_signature
    verify_signature(root, os.environ["ORBIT_RAB_EVIDENCE_PUBLIC_KEY"])
    result = json.loads((root / "result.json").read_text())
    files = {p.relative_to(root).as_posix(): p for p in root.rglob("*") if p.is_file()
             and p.relative_to(root).as_posix() not in ("result.json", "evidence-signature.json")}
    if any(p.is_symlink() for p in root.rglob("*")) or set(files) != set(result["sha256"]):
        raise ValueError("Evidence file set has changed")
    for name, path in files.items():
        value = hashlib.sha256(path.read_bytes()).hexdigest()
        if value != result["sha256"][name]:
            raise ValueError("Signed native evidence changed")
    if result.get("version") != 1 or not result.get("valid"):
        raise ValueError(result.get("error", "Native cleanup was not confirmed"))
    if result.get("completed") is not True or result.get("abandoned") is not False:
        raise ValueError("Native episode never terminated or was abandoned")
    plan, closure = result["plan"], result["closure"]
    if not receipt_valid(plan, result["episode"], result["receipts"], closure):
        raise ValueError("Native task owner did not confirm clean closure")
    native = receipt_result(plan, result["receipts"])
    if native != result["ownerResult"]:
        raise ValueError("Close acknowledgement and independent owner receipt disagree")
    score, success = native_score(native, plan["nativeTask"], plan.get("family", "room"))
    return {"valid": True, "score": score, "success": success, "plan": plan}


def main():
    output = Path(os.environ["ORBIT_OUTPUT"])
    output.mkdir(parents=True, exist_ok=True)
    try:
        result = verify(Path(sys.argv[1]))
    except Exception as exc:
        result = {"valid": False, "error": type(exc).__name__ + ": " + str(exc)}
    (output / "result.json").write_text(json.dumps(result, allow_nan=False, indent=2))
    return 0 if result["valid"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
