"""FlashRSI chooses candidates and tasks; Orbit executes the benchmark and scorer."""

import asyncio
import json
import math
import re
import shutil
import tempfile
from pathlib import Path
from types import MappingProxyType

from flashrsi.benchmarks._data import _split_tasks
from flashrsi.core import Benchmark, Task, Trajectory

from orbit_evals import (EvaluationError, candidate_flashrsi, evaluation_request,
                         evaluation_samples, source_digest)
from ._binding import HarnessBinding
from orbit_evals.candidate_flashrsi import credentials, load_agent, plain
from orbit_evals.protocol import write_json


class FlashRSIBenchmark(Benchmark):
    description = "Orbit-managed benchmark evaluation"

    def __init__(self, options, benchmark_config, client, catalog):
        super().__init__()
        self.options, self.config = plain(options), plain(benchmark_config)
        self.client, self.catalog = client, catalog
        self.binding = HarnessBinding(self.options)
        self.name = self.config["name"]
        primary = next(
            (m for m in catalog.get("metrics", []) if m.get("primary")),
            next((m for m in catalog.get("metrics", []) if m["name"] == "score"), None),
        )
        self.primary_metric = primary["name"] if primary else "score"
        official = catalog.get("official")
        if (
            not official
            or official.get("unit") not in {"task", "sample"}
            or (official.get("metric") or self.primary_metric) != self.primary_metric
            or (primary and not primary.get("higherIsBetter", True))
        ):
            raise ValueError(
                "FlashRSI requires an official mean of a higher-is-better primary metric with one trial per task"
            )
        if self.binding.harness is None:
            capabilities = catalog.get("capabilities") or {}
            if (capabilities.get("candidateProtocol") != "orbit.candidate/1"
                    or capabilities.get("candidateInputKind") != "text"):
                raise ValueError("FlashRSI requires an orbit.candidate/1 single-question text benchmark")
        if not catalog.get("benchmarkDigest"):
            raise ValueError("benchmark catalog must include its pinned digest")
        self._tasks = {}
        for descriptor in catalog["tasks"]:
            if not descriptor.get("supported", True):
                continue
            public = descriptor.get("public") or {}
            prompt = public.get("prompt")
            if not isinstance(prompt, str) or not prompt.strip():
                raise ValueError(
                    f"benchmark task {descriptor['id']} must expose its public prompt; a title is not a question"
                )
            identity = descriptor["id"]
            if identity in self._tasks:
                raise ValueError(f"duplicate benchmark task id: {identity}")
            self._tasks[identity] = Task(
                identity,
                prompt,
                ground_truth=public.get("metadata", {}).get("ground_truth"),
                metadata={
                    **public.get("metadata", {}),
                    "orbit_benchmark": self.name,
                    "orbit_benchmark_digest": catalog["benchmarkDigest"],
                    "orbit_benchmark_content_digest": catalog.get("benchmarkContentDigest"),
                },
            )
        self.metadata = MappingProxyType(
            {
                "provider": "orbit",
                "benchmark": self.name,
                "benchmark_digest": catalog["benchmarkDigest"],
                "benchmark_content_digest": catalog.get("benchmarkContentDigest"),
                "official": official,
            }
        )
        references = self.options.get("credential_env", [])
        self.credential_env = {}
        for reference in references:
            if (
                not isinstance(reference, dict)
                or set(reference) != {"path", "variable"}
                or not isinstance(reference["path"], str)
                or not reference["path"]
                or reference["path"] in self.credential_env
                or not isinstance(reference["variable"], str)
                or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", reference["variable"])
            ):
                raise ValueError(
                    "credential_env requires unique {path, variable} references"
                )
            self.credential_env[reference["path"]] = reference["variable"]
        for key, value in self.options.get("env", {}).items():
            if value and (
                key in self.credential_env.values()
                or re.search(
                    r"api.?key|access.?token|auth.?token|secret|password|credential",
                    key,
                    re.IGNORECASE,
                )
            ):
                raise ValueError(
                    "candidate credentials must use credential_env/pass_env references"
                )

    def load(self):
        if self._splits is None:
            self._splits = _split_tasks(self._tasks.values(), self.config)
        return self._splits

    def grade(self, trajectories):
        raise RuntimeError(
            "Orbit benchmark results are already scored; local grading is unsupported"
        )

    async def evaluate(self, target, tasks, *, snapshot=None, on_rollout=None):
        tasks = tuple(tasks)
        if not tasks:
            return ()
        if len({task.task_id for task in tasks}) != len(tasks):
            raise ValueError(
                "one evaluation requires unique task ids; submit repeated trials separately"
            )
        for task in tasks:
            if task.task_id not in self._tasks:
                raise ValueError(
                    f"task is absent from the pinned benchmark catalog: {task.task_id}"
                )
            original = self._tasks[task.task_id]
            if (
                task.env != original.env
                or task.ground_truth != original.ground_truth
                or task.metadata != original.metadata
            ):
                raise ValueError(
                    "only the public solve prompt may be changed; benchmark task identity and scoring stay fixed"
                )
        selected = snapshot or target.snapshot
        body = await asyncio.to_thread(self._request, target, selected, tasks)
        result = await self.client.evaluate_async(
            body,
            context={"framework": "flashrsi", "candidate_id": selected.id},
        )
        trajectories = await asyncio.to_thread(
            self._trajectories, tasks, selected.id, result, body["methods"][0]
        )
        if on_rollout is not None:
            on_rollout(trajectories)
        return self.validate_results(tasks, trajectories)

    def _request(self, target, selected, tasks):
        ids = [task.task_id for task in tasks]
        if self.binding.harness is not None:
            if any(t.question != self._tasks[t.task_id].question for t in tasks):
                raise ValueError("prompt edits require FlashRSI text candidate mode")
            if self.binding.bundle_from is not None:
                with selected.check_out() as source:
                    return self.binding.request(self.client, self.name, self.catalog, ids,
                                                selected.id, source=source)
            return self.binding.request(self.client, self.name, self.catalog, ids, selected.id)
        method = {"name": "candidate", "agent": "external", "candidate": self._candidate(target, selected)}
        return evaluation_request(self.name, method, ids, catalog=self.catalog,
                                  task_prompts={task.task_id: task.question for task in tasks})

    def _candidate(self, target, selected):
        cls = type(target)
        entry = f"{cls.__module__}:{cls.__qualname__}"
        if cls.__module__ == "__main__" or load_agent(entry) is not cls:
            raise ValueError("Target must be an importable Agent class")
        config = plain(target.config)
        config.pop("source_dir", None)
        config = credentials(config, self.credential_env)
        directory = Path(
            tempfile.mkdtemp(prefix="flashrsi-candidate-", dir=self.client.work_root)
        )
        selected.save(directory / "snapshot.json")
        write_json(
            directory / "config.json",
            {
                "agent_class": entry,
                "snapshot_id": selected.id,
                "config": config,
                "credential_env": self.credential_env,
            },
        )
        shutil.copyfile(candidate_flashrsi.__file__, directory / "entry.py")
        return {
            "inputKind": "text",
            "source": str(directory),
            "digest": source_digest(directory),
            "command": self.options.get(
                "command", ["python3", "/orbit-candidate/entry.py"]
            ),
            "env": self.options.get("env", {}),
            "passEnv": list(
                dict.fromkeys(
                    [*self.options.get("pass_env", []), *self.credential_env.values()]
                )
            ),
            "mounts": self.options.get("mounts", []),
        }

    def _trajectories(self, tasks, snapshot_id, result, submitted=None):
        report = result["report"]
        if report["metric"] != self.primary_metric or len(report["methods"]) != 1:
            raise EvaluationError(
                "evaluation report changed its metric or candidate method"
            )
        method = report["methods"][0]
        entries = evaluation_samples(result, method=submitted["name"] if submitted else None)
        native = self.binding.harness is None
        candidate = (submitted or {}).get("candidate")
        if not native and candidate:
            source = Path(candidate["source"])
            if all((source / f).is_file() for f in ("snapshot.json", "entry.py", "config.json")):
                config = json.loads((source / "config.json").read_text())
                if "snapshot_id" in config and "agent_class" in config:
                    snapshot_id = config["snapshot_id"]
                    native = True
        ids = [task.task_id for task in tasks]
        if len(entries) != len(ids) or {entry["task"] for entry in entries} != set(ids):
            raise EvaluationError(
                "evaluation must return exactly one trial per requested task"
            )
        by_task = {entry["task"]: entry for entry in entries}
        traces, trajectories = {}, []
        for task in tasks:
            entry = by_task[task.task_id]
            if entry["evaluation"] != "valid" or entry["value"] is None:
                raise EvaluationError(
                    "invalid evaluation cannot become FlashRSI fitness"
                )
            run_id = entry["solveRunId"]
            if native:
                if run_id not in traces:
                    traces[run_id] = json.loads(
                        self.client.read_artifact(run_id, "flashrsi-trajectories.json")
                    )
                evidence = traces[run_id]
                if (evidence.get("schema") != "orbit.flashrsi-trajectories/1"
                        or evidence.get("snapshot_id") != snapshot_id):
                    raise EvaluationError("solver trajectory belongs to a different candidate")
                raw = evidence["trajectories"][task.task_id]
            else:
                if run_id not in traces:
                    traces[run_id] = self.client.read_trajectory(run_id)
                atif = traces[run_id]
                raw = {"status": "finished", "output": "", "messages": [
                    {"type": "OrbitTrajectory", "atif": atif, "available": atif is not None}
                ]}
            outcome = entry["outcome"]
            metrics = {
                **outcome.get("metrics", {}),
                self.primary_metric: entry["value"],
            }
            messages = tuple(raw.get("messages", ())) + (
                {
                    "type": "OrbitEvaluation",
                    "job_id": result["job"]["id"],
                    "report_revision": report["revision"],
                    "solve_run_id": run_id,
                    "verify_run_id": entry["verifyRunId"],
                    "trial_id": entry["trial"],
                    "official": method.get("official"),
                    "benchmark_digest": self.catalog["benchmarkDigest"],
                    "benchmark_content_digest": entry["benchmarkContentDigest"],
                    "verification": entry["verification"],
                    "method": entry["method"],
                    "identity": entry["identity"],
                    "artifacts": entry["artifacts"],
                },
            )
            trajectories.append(
                Trajectory(
                    task=task,
                    status=raw["status"],
                    output=raw["output"],
                    messages=messages,
                    metrics=metrics,
                    error_message=raw.get("error_message"),
                    usage=raw.get("usage", {}),
                )
            )
        observed = sum(
            item.metrics[self.primary_metric] for item in trajectories
        ) / len(trajectories)
        official = method.get("official")
        if (
            not official
            or official.get("partial")
            or official.get("value") is None
            or not math.isclose(observed, official["value"], rel_tol=1e-9, abs_tol=1e-9)
        ):
            raise EvaluationError(
                "FlashRSI mean fitness does not match the benchmark official aggregate"
            )
        return tuple(trajectories)

    async def aclose(self):
        await asyncio.to_thread(self.client.close)
