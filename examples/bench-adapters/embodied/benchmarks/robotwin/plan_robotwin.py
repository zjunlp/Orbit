"""Freeze the accepted seed prefix of the native RoboTwin 2.0 evaluator."""

import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "sdk"))
from orbit_embodied.binding import digest, robotwin_seed, seed_asset
from orbit_embodied.evidence import write_json
from orbit_embodied.robotwin import RoboTwinBenchmark
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from reports import report_method


def sample_plan(reference, tasks, seed, trials, max_candidates, previous=None):
    environment = reference["environment"]
    if environment["kind"] != "robotwin":
        raise ValueError("expected a frozen RoboTwin reference")
    if not tasks or len(set(tasks)) != len(tasks) or not set(tasks) <= set(environment["tasks"]):
        raise ValueError("select distinct tasks from the frozen RoboTwin catalog")
    start = 100000 * (1 + seed)
    if not (0 <= seed and 1 <= trials <= max_candidates <= 2 ** 31):
        raise ValueError("invalid native seed or candidate search bounds")
    robotwin_seed(start, max_candidates - 1)

    if previous is not None and (len(previous) != trials * len(tasks)
            or set(row["task"] for row in previous) != set(tasks)):
        raise ValueError("replacement requires the same tasks and trials as the original plan")
    items = []
    for task in tasks:
        initial_digest = seed_asset(reference, task)

        def sample(offset):
            content = {"taskId": task, "benchmarkProfile": reference["id"],
                       "initialStateId": str(offset), "initialStateDigest": initial_digest,
                       "environmentSeed": start, "policySeed": 0, "repetition": 0}
            return {**content, "sampleId": digest(content)}

        accepted, cursor = 0, 0
        if previous is not None:
            rows = [r for r in previous if r["task"] == task]
            if len(rows) != trials:
                raise ValueError(f"{task}: unexpected trial count")
            for row in sorted(rows, key=lambda r: int(r["scene"]["initialStateId"])):
                offset = int(row["scene"]["initialStateId"])
                item = sample(offset)
                if not cursor <= offset < max_candidates or item["sampleId"] != row["sampleRef"]:
                    raise ValueError("report does not match the registration, seed or search bounds")
                cursor = offset + 1
                if row["evaluation"] == "invalid" and row.get("failure") == "sample_rejected":
                    continue
                if row["evaluation"] != "valid" or row["value"] not in (0, 100):
                    raise ValueError("resolve unfinished trials and non-expert errors before replacement")
                items.append(item)
                accepted += 1
        if accepted == trials:
            continue
        benchmark = RoboTwinBenchmark(reference, task)
        for offset in range(cursor, max_candidates):
            if not benchmark.expert_accepts(robotwin_seed(start, offset), offset):
                continue
            items.append(sample(offset))
            accepted += 1
            if accepted == trials:
                break
        if accepted != trials:
            raise ValueError(f"{task}: only {accepted} of {trials} expert-accepted seeds within the search bound")
    return {"version": 1, "items": items, "digest": digest(items)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--reference-file", type=Path, required=True)
    parser.add_argument("--task", action="append", help="repeat to select tasks; defaults to the full catalog")
    parser.add_argument("--seed", type=int, default=0, help="seed argument to the native evaluator")
    parser.add_argument("--trials", type=int, default=100)
    parser.add_argument("--max-candidates", type=int, default=10000, help="seed search limit per task")
    parser.add_argument("--replace-rejected", type=Path, help="native JSON report for the previous plan")
    parser.add_argument("--method", help="method in --replace-rejected")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    reference = json.loads(args.reference_file.read_text())
    tasks = args.task or reference["environment"]["tasks"]
    if bool(args.method) != bool(args.replace_rejected):
        parser.error("--replace-rejected and --method must be used together")
    previous = report_method(args.replace_rejected, args.method)["entries"] if args.replace_rejected else None
    plan = sample_plan(reference, tasks, args.seed, args.trials, args.max_candidates, previous)
    write_json(args.output, plan)


if __name__ == "__main__":
    main()
