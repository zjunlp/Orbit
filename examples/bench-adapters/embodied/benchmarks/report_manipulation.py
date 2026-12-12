"""Compute paper statistics from complete orbit-report/2 exports for one named method."""

import argparse
from itertools import chain
import json
from math import sqrt
from pathlib import Path
from statistics import mean, pstdev, stdev
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from reports import load_results
from benchmarks.configure_manipulation import PH_TASKS


def scores(entries, profile, count, seed, repeats=1, *, continuous=False, secondary=False):
    """Return one series per task, preserving repetition instead of pooling rounds."""
    tasks = {}
    for entry in entries:
        scene = entry.get("scene", {})
        if scene.get("benchmarkProfile", "").split("/")[0] != profile or scene.get("environmentSeed") != seed:
            raise ValueError("unexpected profile or seed block for " + profile)
        values = tasks.setdefault(entry["task"], {})
        key = (scene["repetition"], scene["initialStateId"])
        if key in values:
            raise ValueError("duplicate test episode in " + profile)
        value = entry.get("secondary") if secondary else entry["value"] / 100
        if value is None or not 0 <= value <= 1 or (not continuous and value not in (0, 1)):
            raise ValueError("unexpected score for " + profile)
        values[key] = value
    expected = {(r, str(i)) for r in range(repeats) for i in range(count)}
    if not tasks or any(set(row) != expected for row in tasks.values()):
        raise ValueError("incomplete or nonstandard test set for " + profile)
    return {task: [mean(row[r, str(i)] for i in range(count)) for r in range(repeats)]
            for task, row in tasks.items()}


def rvt(entries):
    rows = scores(entries, "rlbench-rvt18-native", 25, 0, 5)
    if len(rows) != 18:
        raise ValueError("RVT-18 requires all 18 test tasks")
    def summarize(rounds):
        return {"rounds": rounds, "mean": mean(rounds), "std": pstdev(rounds)}
    return {**summarize([mean(column) for column in zip(*rows.values())]),
            "tasks": {task: summarize(row) for task, row in rows.items()}}


def same_samples(runs):
    expected = {row["sampleRef"] for row in runs[0]}
    if any({row["sampleRef"] for row in run} != expected for run in runs[1:]):
        raise ValueError("checkpoints must use identical frozen samples")


def robomimic(runs):
    if len(runs) != 3:
        raise ValueError("RoboMimic requires three distinct training seeds")
    same_samples(list(chain.from_iterable(runs.values())))
    best = {}
    for seed, checkpoints in runs.items():
        results = []
        for entries in checkpoints:
            profile = entries[0]["scene"]["benchmarkProfile"].split("/")[0]
            task = entries[0]["task"]
            if task not in PH_TASKS or profile not in {
                "robomimic-" + task.replace("_", "-") + "-" + kind + "-native" for kind in ("low-dim", "image")
            }:
                raise ValueError("expected one of the five RoboMimic PH simulation tasks and a matching profile")
            rows = scores(entries, profile, 50, 0)
            if len(rows) != 1:
                raise ValueError("evaluate one PH task and observation type at a time")
            results.append(next(iter(rows.values()))[0])
        best[seed] = max(results)
    return {"profile": profile, "best": best, "mean": mean(best.values())}


def paired(entries, profiles, seed, *, continuous=False, secondary=False):
    result = {}
    for profile, size in profiles.items():
        selected = [row for row in entries if row["scene"]["benchmarkProfile"].split("/")[0] == profile]
        rows = scores(selected, profile, 100, seed, continuous=continuous, secondary=secondary)
        if len(rows) != size or set(rows) & set(result):
            raise ValueError("wrong task coverage for " + profile)
        result.update({task: row[0] for task, row in rows.items()})
    if len(entries) != 100 * len(result):
        raise ValueError("unexpected entries outside the paired profiles")
    return result


def bigym(checkpoints):
    steps = sorted(checkpoints)
    if (len(steps) < 5 or steps[0] <= 0 or steps[0] % 5000
            or any(b - a != 5000 for a, b in zip(steps, steps[1:]))):
        raise ValueError("expected at least five consecutive checkpoints spaced 5000 steps apart")
    same_samples(list(checkpoints.values()))
    profiles = {"bigym2-pitch-native": 14, "bigym2-no-pitch-native": 6}
    success = [paired(checkpoints[step], profiles, 620000) for step in steps]
    falls = [paired(checkpoints[step], profiles, 620000, secondary=True) for step in steps[-5:]]

    def summarize(rates, fall_rates):
        last = rates[-5:]
        peak = rates.index(max(rates))  # peak_final_selection breaks ties in favor of the earlier step.
        return {"success": mean(last), "se": stdev(last) / sqrt(5), "fallRate": mean(fall_rates),
                "checkpoints": last, "final": last[-1], "peak": rates[peak], "peakStep": steps[peak]}
    return {"steps": steps[-5:], "evaluatedSteps": steps, "seedBlock": [620000, 620099],
            **summarize([mean(r.values()) for r in success], [mean(r.values()) for r in falls]),
            "tasks": {task: summarize([r[task] for r in success], [r[task] for r in falls]) for task in success[0]}}


def cliport(entries):
    if any(not row["scene"]["benchmarkProfile"].endswith("/4") for row in entries):
        raise ValueError("expected CLIPort v4 registrations with the sequential reset stream")
    demo = entries[0]["scene"]["benchmarkProfile"].startswith("cliport-demo-")
    prefix = "cliport-demo-test" if demo else "cliport-language-test"
    profiles = {prefix + "-native": 9 if demo else 16, prefix + "-push-native": 1 if demo else 2}
    rows = paired(entries, profiles, 10001, continuous=True)
    return {"split": prefix, "meanReward": mean(rows.values()), "tasks": rows}


def perturbations(presets):
    base = presets["none"]
    result = {}
    for preset, rates in presets.items():
        if not rates.keys() <= base.keys():
            raise ValueError("missing unperturbed baseline")
        eligible = [task for task in rates if base[task] >= 0.1]
        delta = [100 * (rates[task] - base[task]) for task in eligible]
        result[preset] = {"rates": rates, "eligible": eligible,
                          "changePercentagePoints": mean(delta) if delta else None}
    return result


def colosseum(runs):
    arms = {"single-arm": {}, "bimanual": {}}
    for entries in runs:
        profile = entries[0]["scene"]["benchmarkProfile"].split("/")[0]
        for arm, presets in arms.items():
            prefix = "colosseum-v2-" + arm + "-"
            if profile.startswith(prefix) and profile.endswith("-native"):
                key = profile[len(prefix):-len("-native")]
                if key in presets:
                    raise ValueError("duplicate Colosseum preset")
                presets[key] = {k: v[0] for k, v in scores(entries, profile, 200, 0).items()}
                break
        else:
            raise ValueError("expected Colosseum V2 profiles")
    if (any(len(presets) != 21 for presets in arms.values())
            or arms["single-arm"].keys() != arms["bimanual"].keys()
            or [len(p.get("none", {})) for p in arms.values()] != [16, 12]
            or sum(len(tasks) for presets in arms.values() for tasks in presets.values()) != 518):
        raise ValueError("expected all 518 applicable pairs across 42 Colosseum profiles")
    return {arm: perturbations(presets) for arm, presets in arms.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--method", required=True)
    sub = parser.add_subparsers(dest="benchmark", required=True)
    sub.add_parser("rlbench").add_argument("report")
    sub.add_parser("cliport").add_argument("reports", nargs=2)
    sub.add_parser("colosseum-v2").add_argument("reports", nargs=42)
    sub.add_parser("robomimic").add_argument("--training-seed", action="append", nargs="+", required=True)
    sub.add_parser("bigym2").add_argument("--checkpoint", action="append", nargs=3, required=True,
                                         metavar=("STEP", "PITCH", "NO_PITCH"))
    args = parser.parse_args()
    trials = set()

    def load(path):
        entries = load_results(Path(path), args.method)
        ids = {row["trial"] for row in entries}
        if len(ids) != len(entries) or ids & trials or any("scene" not in row for row in entries):
            raise ValueError("missing planned scene metadata or reused trial in " + path)
        trials.update(ids)
        return entries

    if args.benchmark == "rlbench":
        result = rvt(load(args.report))
    elif args.benchmark == "cliport":
        result = cliport(list(chain.from_iterable(map(load, args.reports))))
    elif args.benchmark == "colosseum-v2":
        result = colosseum(map(load, args.reports))
    else:
        groups = {}
        for key, *paths in args.training_seed if args.benchmark == "robomimic" else args.checkpoint:
            if not paths or int(key) in groups:
                parser.error("supply a distinct training seed or checkpoint step and its reports")
            rows = list(map(load, paths))
            groups[int(key)] = rows if args.benchmark == "robomimic" else rows[0] + rows[1]
        result = robomimic(groups) if args.benchmark == "robomimic" else bigym(groups)
    print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
