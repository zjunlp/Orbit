"""Check and combine the two original RoboTwin 2.0 joint-control suite reports."""

import argparse
from collections import defaultdict
import json
from pathlib import Path
import statistics
import sys

HERE = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(HERE))
from reports import load_results


def suite_scores(entries, suite, tasks):
    scores = defaultdict(dict)
    for row in entries:
        scene = row["scene"]
        if (scene["benchmarkProfile"] != f"robotwin-2.0-demo-{suite}/4" or scene["repetition"] != 0
                or scene["environmentSeed"] != 100000 or row["value"] not in (0, 100)):
            raise ValueError("expected the standard joint protocol, seed 0 and binary task success")
        key = int(scene["initialStateId"])
        results = scores[row["task"]]
        if key in results:
            raise ValueError("duplicate native scene")
        results[key] = row["value"]
    if set(scores) != set(tasks) or any(len(v) != 100 for v in scores.values()):
        raise ValueError("expected 100 distinct valid episodes per task for the full RoboTwin suite")
    return {task: statistics.mean(rows.values()) for task, rows in scores.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--method", required=True)
    for suite in ("clean", "randomized"):
        parser.add_argument("--" + suite, type=Path, required=True)
    args = parser.parse_args()
    table = json.loads((HERE / "profiles/robotwin-suites.json").read_text())["tasks"]
    if len(set(table)) != 50:
        raise ValueError("expected the 50 benchmark tasks")
    results = {}
    for suite in ("clean", "randomized"):
        scores = suite_scores(load_results(getattr(args, suite), args.method), suite, table)
        results[suite] = {"mean": statistics.mean(scores.values()), "tasks": scores}
    results["average"] = (results["clean"]["mean"] + results["randomized"]["mean"]) / 2
    print(json.dumps(results, indent=2, sort_keys=True, allow_nan=False))


if __name__ == "__main__":
    main()
