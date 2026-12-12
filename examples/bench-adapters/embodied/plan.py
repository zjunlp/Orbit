"""Expand initial states into a frozen sample plan; host requires only Python stdlib."""

import argparse
from itertools import product
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "sdk"))
from orbit_embodied import digest
from orbit_embodied.binding import GENERATED_ENVIRONMENTS, check_plan_resets, fast_wam_seed, seed_asset
from orbit_embodied.libero_plus import catalog as libero_plus_catalog
from orbit_embodied.libero_suites import lifelong_conditions
from orbit_embodied.simpler import initial_state_count
from orbit_embodied.vlabench import initial_state_count as vlabench_state_count
from adapter import catalog


def validate_manipulation_selection(reference, selected, all_tasks):
    environment = reference.get("environment", {})
    kind = environment.get("kind")
    if kind == "colosseum-v2" and all_tasks:
        unsupported = environment.get("unsupported", {})
        applicable = reference.get("scoreCoverage", {}).get("tasks")
        if applicable is None:
            # Older registrations only distinguished disabled perturbations in the reason.
            applicable = [task for task, reason in unsupported.items() if reason.startswith("Missing native assets:")]
        missing = [f"{task}: {unsupported[task]}" for task in applicable if task in unsupported]
        if missing:
            raise ValueError("incomplete Colosseum V2 asset set for --standard: " + ", ".join(missing))
    if kind == "cliport" and any(environment["initialStateCounts"].get(task) != 100 for task in selected):
        raise ValueError("CLIPort --standard requires 100 test episodes per task. "
                         "Use --all-initial-states for a short catalog.")
    if kind == "cliport" and "testEpisodes" in environment and "seedSource" not in environment:
        raise ValueError("regenerate the CLIPort registration with the v3 reset catalogue for --standard")


def main():
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--reference-source", type=Path)
    source.add_argument("--libero-source", type=Path, help="Standalone official LIBERO checkout")
    parser.add_argument("--reference-file", type=Path)
    parser.add_argument("--suite")
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument("--task", action="append")
    selection.add_argument("--all-tasks", action="store_true",
                           help="Plan every task in the selected benchmark catalog")
    states = parser.add_mutually_exclusive_group(required=True)
    states.add_argument("--initial-state", action="append", type=int)
    states.add_argument("--all-initial-states", action="store_true",
                        help="Expand the available initial states or the default budget of generated episodes")
    states.add_argument("--episodes-per-task", type=int, help="Use the first N initial states for each task")
    states.add_argument("--standard", action="store_true",
                        help="Use the benchmark's evaluation budget for the selected tasks and recipe")
    states.add_argument("--all-candidates", action="store_true",
                        help="Include RoboDojo reserve layouts in case of unstable scenes")
    parser.add_argument("--environment-seed", type=int)
    parser.add_argument("--repetitions", type=int, default=1)
    args = parser.parse_args()
    if args.repetitions < 1:
        parser.error("--repetitions must be positive")
    if args.standard and args.libero_source and args.reference_file is None:
        reference = lifelong_conditions(args.suite or "libero_spatial")
    else:
        reference = json.loads((args.reference_file or HERE / "reference.json").read_text())
    environment = reference.get("environment", {})
    kind = environment.get("kind")
    if args.suite is None:
        args.suite = environment.get("suite", "libero_spatial") if kind in ("libero", "libero-plus") else "libero_spatial"
    if kind == "libero" and environment.get("protocol") == "lifelong" and args.suite not in reference["horizons"]:
        parser.error("--suite must match the registered lifelong LIBERO suite")
    if kind == "libero-plus" and environment.get("protocol") == "one-trial":
        if (args.repetitions != 1 or (args.initial_state and args.initial_state != [0])
                or (args.task and len(set(args.task)) != len(args.task))):
            parser.error("LIBERO-Plus evaluates each variant once at initial state 0")
    if args.all_candidates:
        if kind != "robodojo":
            parser.error("--all-candidates is only available for RoboDojo")
        args.all_initial_states = True
    if args.episodes_per_task is not None and args.episodes_per_task <= 0:
        parser.error("--episodes-per-task must be positive")
    if args.standard:
        if kind == "robotwin":
            parser.error("use benchmarks/robotwin/plan_robotwin.py for expert-accepted scenes")
        if args.repetitions != 1:
            parser.error("--standard selects its own number of repetitions")
        if kind == "libero" and environment.get("protocol") == "lifelong":
            args.episodes_per_task = 20
        elif kind == "vla-arena" and environment.get("protocol") != "dm05":
            args.initial_state, args.repetitions = [0], 10
        elif kind == "vlabench":
            args.initial_state = [0]
        elif kind == "behavior1k":
            args.initial_state = range(10)
        else:
            args.all_initial_states = True
            if kind == "rlbench" and environment.get("protocol") == "rvt-test":
                args.repetitions = 5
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
    if args.standard:
        validate_manipulation_selection(reference, selected_tasks, args.all_tasks)
    if not selected_tasks:
        parser.error("no available tasks in the selected benchmark")
    if kind in ("robolab", "robodojo", "behavior1k"):
        if len(set(selected_tasks)) != len(selected_tasks) or (args.initial_state and len(set(args.initial_state)) != len(args.initial_state)):
            parser.error("select each task and initial state once. Use --repetitions for repeats.")
        if any(task not in tasks for task in selected_tasks):
            parser.error("unknown task in the selected benchmark")
    evaluation_seeds = [environment_seed]
    dojo_partitions = kind == "robodojo" and "dimensions" in environment and args.all_initial_states
    if dojo_partitions:
        if args.repetitions != 1:
            parser.error("RoboDojo layout quotas require one attempt per layout. Use --initial-state for repeats.")
        if args.environment_seed is None:
            evaluation_seeds = range(3)
    for environment_seed, task_id in product(evaluation_seeds, selected_tasks):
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
        # A generated trial budget must not change the mapping from trial index to scene seed.
        budgets = {"robocasa365": 50, "robolab": 1, "robomimic": 50, "colosseum-v2": 200}
        plan_count = budgets.get(kind) if count is None else count
        if dojo_partitions and not args.all_candidates:
            base = task_id[:-len("_random")] if task_id.endswith("_random") else task_id
            paired = base in environment["dimensions"]["Generalization"]
            plan_count = 25 if paired else 50
            if count < plan_count:
                parser.error(f"RoboDojo {task_id} seed {environment_seed} needs {plan_count} frozen layouts")
        if args.all_initial_states and plan_count is None:
            parser.error("--all-initial-states requires a fixed native catalog or benchmark budget; "
                         "specify --episodes-per-task N")
        if args.episodes_per_task is not None:
            selected = range(args.episodes_per_task)
        else:
            selected = range(plan_count) if args.all_initial_states else args.initial_state
        limit = count if count is not None else 2 ** 31
        if len(items) + len(selected) * args.repetitions > 100000:
            parser.error("plan exceeds 100,000 samples; split the task selection across jobs")
        for initial_state in selected:
            if not 0 <= initial_state < limit:
                parser.error(f"{task_id}: initial-state index exceeds the selected reset recipe "
                             f"({limit} states available, requested index {initial_state})")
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
