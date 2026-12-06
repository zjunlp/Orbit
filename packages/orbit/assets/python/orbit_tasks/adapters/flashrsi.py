"""Execute pinned FlashRSI Target tasks; grading and Worker edits remain native."""
import asyncio
from collections.abc import Mapping
from contextvars import ContextVar
import json
import os
from pathlib import Path
import re
import tempfile
import uuid

from orbit_tasks import TaskClient
from orbit_tasks.protocol import load_callable


def _plain(value):
    if isinstance(value, Mapping):
        return {k: _plain(v) for k, v in value.items()}
    if isinstance(value, (tuple, list)):
        return [_plain(v) for v in value]
    if isinstance(value, Path):
        return str(value)
    return value


def _credentials(value, references, *, resolve=False, path=""):
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            location = f"{path}.{key}".lstrip(".")
            if location in references:
                variable = references[location]
                if not isinstance(variable, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", variable):
                    raise ValueError("credential_env values must be environment variable names")
                result[key] = os.environ[variable] if resolve else None
            elif re.search(r"api.?key|access.?token|auth.?token|secret|password|credential", key, re.I) and item:
                raise ValueError(f"map credential {location} through credential_env")
            else:
                result[key] = _credentials(item, references, resolve=resolve, path=location)
        return result
    if isinstance(value, list):
        return [_credentials(v, references, resolve=resolve, path=f"{path}.{i}") for i, v in enumerate(value)]
    return value


class FlashRSIExecutor:
    def __init__(self, config):
        options = dict(config)
        self.experiment = options.pop("experiment_id", "flashrsi")
        references = options.pop("credential_env", [])
        if not isinstance(references, list):
            raise ValueError("credential_env must be a list of {path, variable} references")
        self.credential_env = {}
        for reference in references:
            if (not isinstance(reference, dict) or set(reference) != {"path", "variable"}
                    or not isinstance(reference["path"], str) or not reference["path"]
                    or reference["path"] in self.credential_env
                    or not isinstance(reference["variable"], str)
                    or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", reference["variable"])):
                raise ValueError("credential_env requires unique paths and environment variable names")
            self.credential_env[reference["path"]] = reference["variable"]
        options.setdefault("backend", "docker")
        options["pass_env"] = list(dict.fromkeys([*options.get("pass_env", ()),
                                                  *self.credential_env.values()]))
        self.client = TaskClient(**options)
        self._evaluation = ContextVar("orbit_flashrsi_evaluation", default=None)

    def validate(self, agent, tasks):
        supported = {None} if self.client.backend == "docker" else {"supplied_context"}
        unsupported = {task.env for task in tasks if task.env not in supported}
        if unsupported:
            raise ValueError(f"unsupported FlashRSI environments {unsupported!r}: "
                             "use docker for ordinary questions or process for supplied_context")
        if self.client.backend == "process":
            from flashrsi.integrations import supplied_context, _model_egress
            supplied_context._check(agent)
            _model_egress._origins(agent.config)
            if self.client.resources["memGB"] < 3:
                raise ValueError("supplied_context requires at least 3 GiB for its native 2 GiB target and proxy")
        self._evaluation.set(str(uuid.uuid4()))

    async def __call__(self, agent, task):
        expected = None if self.client.backend == "docker" else "supplied_context"
        if task.env != expected:
            raise ValueError(f"FlashRSI {self.client.backend} execution requires env={expected!r}")
        cls = type(agent)
        entry = f"{cls.__module__}:{cls.__qualname__}"
        if cls.__module__ == "__main__" or load_callable(entry) is not cls:
            raise ValueError("Target must be an importable Agent class")
        directory = self.client.directory()
        agent.snapshot.save(directory / "snapshot.json")
        config = _plain(agent.config)
        source_dir = config.pop("source_dir", None)
        config = _credentials(config, self.credential_env)
        ticket = self.client.prepare(adapter="flashrsi", worker=__name__ + ":run",
            payload={"agent_class": entry, "config": config, "credential_env": self.credential_env,
                     "snapshot": json.loads((directory / "snapshot.json").read_text()),
                     "source_dir": source_dir, "env": task.env, "question": task.question},
            context={"experiment_id": self.experiment, "evaluation_id": self._evaluation.get() or str(uuid.uuid4()),
                     "task_id": task.task_id, "attempt": str(uuid.uuid4()),
                     "candidate_id": agent.snapshot.id}, directory=directory)
        result = (await self.client.execute_async(ticket))["result"]
        from flashrsi.core import Trajectory
        return Trajectory(**result)

    async def aclose(self):
        await asyncio.to_thread(self.client.close)


def create_executor(config):
    return FlashRSIExecutor(_plain(config))


def run(payload, runtime):
    from flashrsi.core import Agent, Snapshot, Task
    from flashrsi._records import _redact, _secrets, _trajectory_record
    cls = load_callable(payload["agent_class"])
    if not isinstance(cls, type) or not issubclass(cls, Agent):
        raise ValueError("worker requires an Agent subclass")
    config = _credentials(payload["config"], payload["credential_env"], resolve=True)
    agent = cls(config)
    with tempfile.TemporaryDirectory(prefix="orbit-snapshot-") as temporary:
        path = Path(temporary) / "snapshot.json"
        path.write_text(json.dumps(payload["snapshot"]))
        snapshot = Snapshot.load(path)
    if snapshot.agent_type != cls.name or snapshot.id != runtime["context"]["candidate_id"]:
        raise ValueError("selected Snapshot identity does not match the task")
    # This is the same native restore boundary as FlashRSI's container entry point.
    agent._snapshot = snapshot
    if payload.get("env") == "supplied_context":
        from flashrsi.integrations import supplied_context
        if payload.get("source_dir") is not None:
            agent.config["source_dir"] = payload["source_dir"]
        supplied_context.bind(agent)
        task = Task(runtime["context"]["task_id"], payload["question"], env="supplied_context")
        result, = asyncio.run(agent.rollout((task,)))
    elif payload.get("env") is None:
        result = asyncio.run(agent.run(payload["question"]))
    else:
        raise ValueError("unsupported native environment")
    record = _trajectory_record(result)
    record.pop("task", None)
    return _redact(record, _secrets(config))
