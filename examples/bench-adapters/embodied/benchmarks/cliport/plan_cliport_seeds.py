"""Freeze CLIPort's single-task test stream from demo filenames or native oracle successes."""

import argparse
from concurrent.futures import ProcessPoolExecutor
from functools import partial
import json
import os
from pathlib import Path
import random
import sys
import tempfile

import numpy as np

from orbit_embodied.binding import file_digest
from orbit_embodied.cliport import ASSETS_ROOT, SUCCESS_REWARD, TEST_DATA, TEST_SEED, native_catalog, reset_digest


def dataset_episodes(root, name, count, goals):
    directory = root / (name + "-test")
    episodes = []
    for index in range(count):
        matches = list((directory / "action").glob(f"{index:06d}-*.pkl"))
        if len(matches) != 1:
            raise ValueError(f"{directory}: expected one action file for episode {index}")
        seed = int(matches[0].stem[7:])
        if matches[0].name != f"{index:06d}-{seed}.pkl":
            raise ValueError("invalid CLIPort demo filename")
        row = {"seed": seed}
        if goals:
            row["goal"] = {field: file_digest(directory / field / matches[0].name) for field in ("color", "depth")}
        episodes.append(row)
    return episodes


def rollout_oracle(env, name, episodes):
    from cliport import tasks

    task = tasks.names[name]()
    task.mode = "test"
    oracle = task.oracle(env)
    accepted = []
    for seed in range(TEST_SEED, TEST_SEED + 20000, 2):
        # demos.py keeps one task instance and lets reset mutate the shared palettes.
        np.random.seed(seed)
        random.seed(seed)
        env.set_task(task)
        observation = env.reset()
        info, total = env.info, 0.0
        for _ in range(task.max_steps):
            action = oracle.act(observation, info)
            observation, reward, done, info = env.step(action)
            total += reward
            if done:
                break
        if total > SUCCESS_REWARD:
            accepted.append({"seed": seed})
            if len(accepted) == episodes:
                return accepted
    raise RuntimeError(f"{name}: found only {len(accepted)} oracle-qualified test seeds")


def freeze_resets(env, name, episodes):
    from cliport import tasks
    from cliport.utils import utils

    # eval.py seeds Python once per run, then only seeds NumPy and the environment per demo.
    # Count consumed RNG words to reconstruct any episode without replaying earlier simulations.
    random.seed(0)
    stream = random.Random(0)
    words = 0
    for row in episodes:
        row.update(randomWords=words, trainColors=list(utils.TRAIN_COLORS), evalColors=list(utils.EVAL_COLORS))
        np.random.seed(row["seed"])
        task = tasks.names[name]()
        task.mode = "test"
        env.seed(row["seed"])
        env.set_task(task)
        raw = env.reset()
        row.update(horizon=task.max_steps, resetDigest=reset_digest(raw, env.info["lang_goal"]))
        target = random.getstate()
        while stream.getstate() != target:
            if words >= 1000000:
                raise ValueError("cannot reproduce CLIPort test RNG stream")
            stream.getrandbits(32)
            words += 1


def qualified_episodes(name, episodes, dataset, goals):
    from cliport.environments.environment import Environment
    from cliport.utils import utils
    import pybullet

    original = utils.TRAIN_COLORS[:], utils.EVAL_COLORS[:]
    with tempfile.TemporaryDirectory(prefix="cliport-oracle-") as scratch:
        previous = tempfile.tempdir
        tempfile.tempdir = scratch
        try:
            env = Environment(ASSETS_ROOT, disp=False, shared_memory=False, hz=480)
            if dataset:
                rows = dataset_episodes(Path(TEST_DATA), name, episodes, goals)
            else:
                rows = rollout_oracle(env, name, episodes)
                utils.TRAIN_COLORS[:], utils.EVAL_COLORS[:] = original
            freeze_resets(env, name, rows)
            print(f"{name} ({episodes} test seeds, last seed {rows[-1]['seed']})", file=sys.stderr, flush=True)
            return name, rows
        finally:
            if pybullet.isConnected():
                pybullet.disconnect()
            utils.TRAIN_COLORS[:], utils.EVAL_COLORS[:] = original
            tempfile.tempdir = previous


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--episodes", type=int, default=100)
    parser.add_argument("--jobs", type=int, default=1)
    parser.add_argument("--conditioning", choices=("language", "demo"), default="language")
    parser.add_argument("--dataset", action="store_true")
    args = parser.parse_args()
    if not 1 <= args.episodes <= 100 or args.jobs < 1:
        parser.error("episodes must be between 1 and 100, jobs must be positive")
    if args.conditioning == "demo" and not args.dataset:
        parser.error("demo conditioning requires the native test dataset")
    catalog = native_catalog()[args.conditioning]
    collect = partial(qualified_episodes, episodes=args.episodes, dataset=args.dataset,
                      goals=args.conditioning == "demo")
    with ProcessPoolExecutor(max_workers=min(args.jobs, len(catalog), os.cpu_count() or 1)) as executor:
        rows = dict(executor.map(collect, catalog))
    print("\nORBIT_CLIPORT_EPISODES=" + json.dumps(rows), flush=True)


if __name__ == "__main__":
    main()
