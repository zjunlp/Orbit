"""FlashRSI chooses candidates and tasks; Orbit executes the benchmark and scorer."""

import asyncio
import hashlib
import json
import re
import shutil
import tempfile
from pathlib import Path
from types import MappingProxyType

from flashrsi.benchmarks._data import _split_tasks
from flashrsi.core import Benchmark, Task, Trajectory
from orbit_evals import ChainSchedule, EvaluationError, evaluation_request, source_digest

from .._binding import HarnessBinding
from .._scheduling import StructurePlan
from . import candidate
from .candidate import credentials, load_agent, plain
from .feedback import NATIVE_FILE, project, scoring


class _FlashSchedule(ChainSchedule):
    def _prepare_plan(self, plan):
        return StructurePlan(plan, methods=("gepa", "opro"))

    def _transition(self, previous, batch):
        if batch in ("test", "frozen-test"):
            return None, None
        if batch == "gepa-baseline":
            return "baseline", None
        match = re.fullmatch(r"gepa-(\d+)-(parent|screen|dev)", batch)
        if not match:
            return super()._transition(previous, batch)
        index, stage = match.groups()
        if stage == "parent":
            if index == "0":
                return stage, True if previous == "gepa-baseline" else None
            prior = f"gepa-{int(index) - 1}"
            if previous in (f"{prior}-parent", f"{prior}-screen"):
                return stage, False
            return stage, True if previous == f"{prior}-dev" else None
        source = "parent" if stage == "screen" else "screen"
        return stage, True if previous == f"gepa-{index}-{source}" else None


class FlashRSIBenchmark(Benchmark):
    description = "Orbit-managed benchmark evaluation"

    def __init__(self, options, benchmark_config, client, catalog):
        super().__init__()
        self.options, self.config = plain(options), plain(benchmark_config)
        self.client, self.catalog = client, catalog
        scale = self.options.pop("score_scale", "native")
        scheduling = self.options.pop("scheduling", None)
        self.scheduling_workload = (
            _FlashSchedule(client.work_root, **scheduling) if scheduling is not None else None
        )
        binding = self.options.copy()
        self.bundle_scope = binding.pop("bundle_scope", "editing")
        if self.bundle_scope not in ("editing", "execution"):
            raise ValueError("bundle_scope must be editing or execution")
        if "bundle_scope" in self.options and not binding.get("bundle_from"):
            raise ValueError("bundle_scope requires bundle_from")
        self.binding = HarnessBinding(binding)
        self.name = self.config["name"]
        self.primary_metric, self.bounds = scoring(catalog, scale)
        if self.binding.harness is None:
            capabilities = catalog.get("capabilities") or {}
            if (
                capabilities.get("candidateProtocol") != "orbit.candidate/1"
                or capabilities.get("candidateInputKind") != "text"
            ):
                raise ValueError(
                    "FlashRSI requires an orbit.candidate/1 single-question text benchmark"
                )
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
        metadata = {
            "provider": "orbit",
            "benchmark": self.name,
            "benchmark_digest": catalog["benchmarkDigest"],
            "benchmark_content_digest": catalog.get("benchmarkContentDigest"),
            "official": catalog["official"],
            "score_scale": scale,
        }
        if self.config.get("split_manifest") is not None:
            # FlashRSI's ordered manifest selects from the checked catalog, without resampling.
            from flashrsi.benchmarks.terminal_bench._splits import _manifest_splits

            self._splits = _manifest_splits(self._tasks.values(), self.config)
            self._tasks = {t.task_id: t for tasks in self._splits.values() for t in tasks}
            ids = {role: [t.task_id for t in tasks] for role, tasks in self._splits.items()}
            encoded = json.dumps(ids, sort_keys=True, separators=(",", ":")).encode()
            metadata["split_digest"] = "sha256:" + hashlib.sha256(encoded).hexdigest()
        self.metadata = MappingProxyType(metadata)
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
                raise ValueError("credential_env requires unique {path, variable} references")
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

    async def evaluate(self, target, tasks, *, snapshot=None, on_rollout=None, call_id=None,
                       workload=None):
        """Repeat a call_id only to reconnect to that measurement, including its original revision."""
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
        config = self._target(target) if self.binding.harness is None else None
        workload = plain(workload)
        if self.scheduling_workload is not None:
            self.scheduling_workload.check(workload, solves=len(tasks))
            if call_id is None:
                raise EvaluationError("scheduled FlashRSI evaluations require a stable call_id")
        checkpoint = None
        intent = None
        if call_id is not None:
            if not isinstance(call_id, str) or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}", call_id):
                raise ValueError("call_id must be a short experiment-scoped identifier")
            checkpoint = self.client.work_root / f"flash-{call_id}"
            intent = {
                "snapshot": selected.id,
                "benchmark": plain(self.metadata),
                "tasks": [(t.task_id, t.question) for t in tasks],
                "options": self.options,
                "target": config,
            }
            if workload is not None:
                intent["workload"] = workload
        if checkpoint and (checkpoint / "ticket.json").is_file():
            result = await self.client.resume_async(checkpoint, intent=intent)
        else:
            body = await asyncio.to_thread(self._request, config, selected, tasks)
            if workload is not None:
                body["workload"] = workload
            context = {"framework": "flashrsi", "candidate_id": selected.id, "call_id": call_id}
            submission = body["methods"][0].get("candidate", {})
            if config is not None:
                context["native_snapshot_id"] = selected.id
            elif submission.get("feedback") == NATIVE_FILE:
                saved = json.loads((Path(submission["source"]) / "config.json").read_text())
                context["native_snapshot_id"] = saved["snapshot_id"]
            result = await self.client.evaluate_async(
                body,
                context=context,
                checkpoint=checkpoint,
                intent=intent,
                prefetch=(),
            )
        trajectories = await asyncio.to_thread(self._trajectories, tasks, result)
        checked = self.validate_results(tasks, trajectories)
        if on_rollout is not None:
            on_rollout(checked)
        return checked

    def _request(self, config, selected, tasks):
        ids = [task.task_id for task in tasks]
        if self.binding.harness is not None:
            if any(t.question != self._tasks[t.task_id].question for t in tasks):
                raise ValueError("prompt edits require FlashRSI text candidate mode")
            if self.binding.bundle_from is not None:
                # Match FlashRSI Agent.run for deployments that need the non-editable runtime.
                export = (
                    selected._export(full=True)
                    if self.bundle_scope == "execution"
                    else selected.check_out()
                )
                with export as source:
                    return self.binding.request(
                        self.client, self.name, self.catalog, ids, selected.id, source=source
                    )
            return self.binding.request(self.client, self.name, self.catalog, ids, selected.id)
        method = {
            "name": "candidate",
            "agent": "external",
            "candidate": self._candidate(config, selected),
        }
        return evaluation_request(
            self.name,
            method,
            ids,
            catalog=self.catalog,
            task_prompts={task.task_id: task.question for task in tasks},
        )

    def _target(self, target):
        cls = type(target)
        entry = f"{cls.__module__}:{cls.__qualname__}"
        if cls.__module__ == "__main__" or load_agent(entry) is not cls:
            raise ValueError("Target must be an importable Agent class")
        config = plain(target.config)
        config.pop("source_dir", None)
        return {
            "agent_class": entry,
            "config": credentials(config, self.credential_env),
            "credential_env": self.credential_env,
        }

    def _candidate(self, config, selected):
        directory = Path(tempfile.mkdtemp(prefix="flashrsi-candidate-", dir=self.client.work_root))
        selected.save(directory / "snapshot.json")
        (directory / "config.json").write_text(
            json.dumps({**config, "snapshot_id": selected.id}, sort_keys=True, allow_nan=False),
            encoding="utf-8",
        )
        shutil.copyfile(candidate.__file__, directory / "entry.py")
        return {
            "feedback": NATIVE_FILE,
            "inputKind": "text",
            "source": str(directory),
            "digest": source_digest(directory),
            "command": self.options.get("command", ["python3", "/orbit-candidate/entry.py"]),
            "env": self.options.get("env", {}),
            "passEnv": list(
                dict.fromkeys([*self.options.get("pass_env", []), *self.credential_env.values()])
            ),
            "mounts": self.options.get("mounts", []),
        }

    def _trajectories(self, tasks, result):
        methods = result["job"]["spec"]["methods"]
        if len(methods) != 1 or len(result["report"]["methods"]) != 1:
            raise EvaluationError("unexpected methods in Orbit benchmark report")
        native_id = result["context"].get("native_snapshot_id")
        if (methods[0].get("candidate", {}).get("feedback") == NATIVE_FILE) != bool(native_id):
            raise EvaluationError("missing or mismatched native Snapshot receipt")
        rows = project(
            tasks, result, methods[0]["name"], self.primary_metric, self.bounds, native_id
        )
        return tuple(Trajectory(**row) for row in rows)

    async def aclose(self):
        await asyncio.to_thread(self.client.close)
