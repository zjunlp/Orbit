"""Extract just the initial states and rollout budgets from the released demonstrations."""

import ast
import json
from pathlib import Path

from orbit_embodied.binding import file_digest


DATASET = {"repository": "https://huggingface.co/datasets/libero-mem/LIBERO-Mem-Raw",
           "commit": "61917674055e8b1cbbfd22c1b54c28d20c1a1584"}
EVALUATOR = "scripts/mem_6_run_evaluation_env_pred.py"
RAW_HASHES = (
    "23230bd34e291d321158822c4f5b24c7830ec5c049dab72a79a814538a864f2d",
    "f893196fa53a60903fcfa9b380dd357887fe7b000332357a9d7f0aa542fa563f",
    "7794c587646c3bb28fcf146c5673625fd1d354ef3c820f86192d563776581bdb",
    "ee1f828a392cd32df2df35e26cc5ea84e21ba6dd4dcaf46ce760e66699319538",
    "77246ed847b37905fcd8fd236a6aa2b1cd520c351d6a08fc08f9d768fffae0cd",
    "0341d34d5da651db56b41d984e4b51954672cdbd8d1c6eb209197668ec4ba54f",
    "257f2a48d7c127c1abe45d0feea0f146e1a01165693be5f535fef3a2dd48d71c",
    "77dcad3d4f04b36441a70dc95b4cd2131189c5ebfa105bf92ce5d2a8125a16af",
    "16ddf346d85a647d3611cb37b2b68fd82b32e6d456359b332ed0268a4db5cf2a",
    "53afeac724e9ead7eedf289e9fc985f87b071aa9146b3694d6c25e16760bc72c",
)


def episode_budget(actions, minimum):
    import numpy as np

    # The evaluator retains the whole sequence if every action is a no-op.
    start = next((i for i, action in enumerate(actions) if np.linalg.norm(action[:-1]) >= 1e-4), 0)
    return max(minimum, len(actions) - start + 20)


def extract_episodes(data, minimum):
    import numpy as np

    if set(data) != {f"demo_{i}" for i in range(1, 121)}:
        raise ValueError("expected all 120 numbered LIBERO-Mem demonstrations")
    splits = {}
    for split, first in (("seen", 1), ("unseen", 101)):
        episodes = splits[split] = []
        for index in range(first, first + 20):
            demo = data[f"demo_{index}"]
            state = demo["init_state"][()] if "init_state" in demo else demo["states"][0]
            if state.ndim != 1 or not np.isfinite(state).all():
                raise ValueError("invalid LIBERO-Mem initial state")
            episodes.append({"demo": index, "state": state.tolist(),
                             "horizon": episode_budget(demo["actions"][()], minimum)})
    return splits


def prepare_raw(source, directory, expected, output):
    import h5py

    tree = ast.parse((source / EVALUATOR).read_text())
    assignment, = (node for node in tree.body if isinstance(node, ast.Assign)
                   and any(isinstance(t, ast.Name) and t.id == "TASK_LENGTHS" for t in node.targets))
    minimums = ast.literal_eval(assignment.value)
    for name, checksum in expected.items():
        path = directory / (name + "_demo.hdf5")
        if file_digest(path) != checksum:
            raise ValueError("unrecognized LIBERO-Mem-Raw file " + path.name)
        instruction = name.split("_", 3)[3].replace("_", " ")
        with h5py.File(path, "r") as stream:
            episodes = extract_episodes(stream["data"], minimums[instruction])
        (Path(output) / (name + ".json")).write_text(json.dumps(
            {"sourceDigest": checksum, "episodes": episodes}, allow_nan=False, separators=(",", ":")))
