"""Expand initial states into a frozen sample plan; host requires only Python stdlib."""

import argparse
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "sdk"))
from orbit_embodied import digest
from orbit_embodied.binding import GENERATED_ENVIRONMENTS, check_plan_resets, fast_wam_seed, seed_asset
from orbit_embodied.libero_plus import catalog as libero_plus_catalog
from orbit_embodied.simpler import initial_state_count
from orbit_embodied.vlabench import initial_state_count as vlabench_state_count
from adapter import catalog


def main():
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--reference-source", type=Path)
    source.add_argument("--libero-source", type=Path, help="Standalone official LIBERO checkout")
    parser.add_argument("--reference-file", type=Path, default=HERE / "reference.json")
    parser.add_argument("--suite", default="libero_spatial")
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument("--task", action="append")
    selection.add_argument("--all-tasks", action="store_true",
                           help="Plan every task in the selected benchmark catalog")
    states = parser.add_mutually_exclusive_group(required=True)
    states.add_argument("--initial-state", action="append", type=int)
    states.add_argument("--all-initial-states", action="store_true",
                        help="Expand the fixed native catalog or RoboCasa365 trials 0–49 per task")
    parser.add_argument("--environment-seed", type=int)
    parser.add_argument("--repetitions", type=int, default=1)
    args = parser.parse_args()
    if args.repetitions < 1:
        parser.error("--repetitions must be positive")
    reference = json.loads(args.reference_file.read_text())
    environment = reference.get("environment", {})
    kind = environment.get("kind")
    if kind == "robocasa365":
        if args.all_initial_states and args.repetitions != 1:
            parser.error("RoboCasa365 --all-initial-states requires --repetitions 1. "
                         "Use --initial-state to repeat a specific reset.")
        if args.task and len(set(args.task)) != len(args.task):
            parser.error("select each RoboCasa365 task only once")
        if args.initial_state and len(set(args.initial_state)) != len(args.initial_state):
            parser.error("select each RoboCasa365 initial state only once. Use --repetitions for repeats.")
    fixed_seed = fast_wam_seed(reference)
    environment_seed = args.environment_seed
    if fixed_seed is not None:
        if environment_seed is not None and environment_seed != fixed_seed:
            parser.error(f"Fast-WAM requires the frozen LIBERO environment seed {fixed_seed}")
        environment_seed = fixed_seed
    if environment_seed is None:
        defaults = {"calvin": 0, "robodojo": 0, "vlabench": 42, "vima-bench": 42, "robomimic": 0, "colosseum-v2": 0}
        default_seed = 0 if environment.get("protocol") == "rvt-test" else defaults.get(kind, 7)
        if (reference["id"] == "openvla-oft-libero-reference/1"
                or (kind == "robocasa365" and environment.get("protocol") == "diffusion-policy")):
            default_seed = reference["parameters"]["environmentSeed"]
        environment_seed = environment.get("environmentSeed", default_seed)
    generated = kind in GENERATED_ENVIRONMENTS
    if args.libero_source and (generated or kind == "libero-plus"):
        parser.error("--libero-source requires a base LIBERO evaluation profile")
    uint32_seed = (kind in ("robolab", "robodojo", "robomimic", "vima-bench", "colosseum-v2")
                   or "initialStateCounts" in environment)
    if environment_seed < 0:
        raise ValueError("environment seed must be nonnegative")
    if generated:
        tasks = {task: {"tags": {"initialStateDigest": seed_asset(reference, task)}}
                 for task in environment["tasks"]}
    else:
        if kind == "libero-plus":
            if args.suite != environment["suite"]:
                parser.error("--suite must match the registered LIBERO-Plus suite")
            listing = libero_plus_catalog(args.reference_source, args.suite)
        else:
            listing = catalog(args.libero_source or args.reference_source, args.suite,
                              standalone=args.libero_source is not None)
        tasks = {task["id"]: task for task in listing if task["supported"]}
    items = []
    unsupported = environment.get("unsupported", {})
    selected_tasks = [task for task in tasks if task not in unsupported] if args.all_tasks else args.task
    if not selected_tasks:
        parser.error("no available tasks in the selected benchmark")
    for task_id in selected_tasks:
        if task_id in unsupported:
            raise ValueError("unsupported task " + task_id + ": " + unsupported[task_id])
        if kind == "robocasa365" and task_id not in tasks:
            parser.error("unknown RoboCasa365 task in this registration: " + task_id)
        task = tasks[task_id]
        if kind == "calvin":
            count = len(environment["catalog"]["sequences"])
        elif "initialStateCount" in task["tags"]:
            count = int(task["tags"]["initialStateCount"])
        elif kind == "vlabench":
            count = vlabench_state_count(environment, task_id)
        elif kind in ("robocasa-v02", "rlbench"):
            count = environment.get("initialStateCount")
        elif "initialStateCounts" in environment:
            count = environment["initialStateCounts"][task_id]
        else:
            count = initial_state_count(environment, task_id)
        if kind == "robodojo":
            count = len(environment.get("layouts", {}).get(task_id, {}).get(str(environment_seed), []))
            if not count:
                raise ValueError("no frozen RoboDojo layouts for the selected task and evaluation seed")
        # Generated RoboCasa365 resets have a standard trial budget, but no fixed catalog limit.
        plan_count = 50 if kind == "robocasa365" and count is None else count
        if args.all_initial_states and plan_count is None:
            parser.error("--all-initial-states requires a fixed native catalog")
        selected = range(plan_count) if args.all_initial_states else args.initial_state
        limit = count if count is not None else 2 ** 31
        for initial_state in selected:
            if not 0 <= initial_state < limit:
                raise ValueError("initial-state index exceeds the selected reset recipe")
            scene_seed = environment_seed if count is not None else environment_seed + initial_state
            if uint32_seed and scene_seed >= 2 ** 32:
                raise ValueError("scene seed must fit in an unsigned 32-bit integer")
            for repetition in range(args.repetitions):
                content = {"taskId": task_id, "benchmarkProfile": reference["id"],
                           "initialStateId": str(initial_state), "initialStateDigest": task["tags"]["initialStateDigest"],
                           "environmentSeed": environment_seed, "policySeed": 0, "repetition": repetition}
                items.append({"sampleId": digest(content), **content})
    check_plan_resets(items, reference)
    result = {"version": 1, "items": items, "digest": digest(items)}
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
