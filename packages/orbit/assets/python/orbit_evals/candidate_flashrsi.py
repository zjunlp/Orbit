"""Run a FlashRSI candidate's Agent only; the Orbit benchmark owns grading."""

import asyncio
import importlib
import json
import os
import re
from collections.abc import Mapping
from pathlib import Path


def plain(value):
    if isinstance(value, Mapping):
        return {key: plain(item) for key, item in value.items()}
    if isinstance(value, (tuple, list)):
        return [plain(item) for item in value]
    if isinstance(value, Path):
        return str(value)
    return value


def credentials(value, references, *, resolve=False, path=""):
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            location = f"{path}.{key}".lstrip(".")
            if location in references:
                variable = references[location]
                secret = os.environ.get(variable)
                if secret is None:
                    raise ValueError(
                        f"credential environment variable is unavailable: {variable}"
                    )
                if not resolve and item is not None and item != secret:
                    raise ValueError(
                        f"credential reference differs from effective configuration: {location}"
                    )
                result[key] = secret if resolve else None
            elif (
                re.search(
                    r"api.?key|access.?token|auth.?token|secret|password|credential",
                    key,
                    re.IGNORECASE,
                )
                and item
            ):
                raise ValueError(f"map credential {location} through credential_env")
            else:
                result[key] = credentials(
                    item, references, resolve=resolve, path=location
                )
        return result
    if isinstance(value, list):
        return [
            credentials(item, references, resolve=resolve, path=f"{path}.{index}")
            for index, item in enumerate(value)
        ]
    return value


def load_agent(entry):
    from flashrsi.core import Agent

    module, name = entry.split(":")
    value = importlib.import_module(module)
    for part in name.split("."):
        value = getattr(value, part)
    if not isinstance(value, type) or not issubclass(value, Agent):
        raise TypeError("candidate requires an importable FlashRSI Agent class")
    return value


async def solve(directory, task, output):
    from flashrsi._records import _redact, _secrets, _trajectory_record
    from flashrsi.core import Snapshot

    if (
        task.get("schema") != "orbit.candidate/1"
        or task.get("input", {}).get("kind") != "text"
    ):
        raise ValueError(
            "FlashRSI candidate supports text benchmark input only; workspace and interactive tasks are unsupported"
        )
    questions = task["input"].get("questions", [])
    if len(questions) != 1:
        raise ValueError(
            "FlashRSI candidate requires exactly one text question per trial"
        )
    question = questions[0]
    if not isinstance(question.get("id"), str) or not isinstance(
        question.get("prompt"), str
    ):
        raise TypeError("text benchmark input must contain a question id and prompt")
    identity = task.get("task_id")
    payload = json.loads((directory / "config.json").read_text())
    if not isinstance(identity, str) or identity not in payload["prompts"]:
        raise ValueError("benchmark task_id must match a selected public catalog task")
    original = payload["prompts"][identity]["original"]
    if question["prompt"] != original:
        raise ValueError("benchmark prompt differs from the pinned public catalog")
    selected = Snapshot.load(directory / "snapshot.json")
    if selected.id != payload["snapshot_id"]:
        raise ValueError("candidate Snapshot identity changed")
    config = credentials(payload["config"], payload["credential_env"], resolve=True)
    agent = load_agent(payload["agent_class"]).from_snapshot(selected, config)
    prompt = payload["prompts"][identity]["selected"]
    trajectory = await agent.run(prompt, working_dir=Path(task["workdir"]))
    record = _trajectory_record(trajectory)
    record.pop("task", None)
    records = {identity: _redact(record, _secrets(config))}
    answers = {question["id"]: records[identity]["output"]}
    output.mkdir(parents=True, exist_ok=True)
    (output / "answers.json").write_text(json.dumps(answers, ensure_ascii=False))
    (output / "flashrsi-trajectories.json").write_text(
        json.dumps(
            {
                "schema": "orbit.flashrsi-trajectories/1",
                "snapshot_id": selected.id,
                "trajectories": records,
            },
            ensure_ascii=False,
        )
    )


def main():
    task = json.loads(Path(os.environ["ORBIT_CANDIDATE_TASK"]).read_text())
    asyncio.run(
        solve(Path(__file__).resolve().parent, task, Path(os.environ["ORBIT_OUTPUT"]))
    )


if __name__ == "__main__":
    main()
