"""HarnessGrad owns admission, sampling, caching, grading and the RSI loop."""
import copy
import inspect
import json
import os
from pathlib import Path
import sys
import uuid

from orbit_tasks import TaskClient, TaskError

OPTIONS = {"sandbox", "timeout_s", "verify_timeout_s", "setup", "verifier", "env",
           "run_id", "run_seed", "trial_id", "recordings_root", "observation",
           "harness_runtime_identity", "dataset_runtime_identity", "_expected_external", "_private_paths"}


def _json(value):
    if isinstance(value, Path):
        return str(value)
    raise TypeError(f"unsupported native value: {type(value).__name__}")


class HarnessGradExecutor:
    def __init__(self, config, *, context):
        if sys.version_info < (3, 12):
            raise ValueError("HarnessGrad requires Python 3.12+")
        from harnessgrad.execution.trial_executor import export_task_runtime, validate_task_runtime
        options = dict(config)
        self.runtime = copy.deepcopy(context.get("runtime") or export_task_runtime())
        self.runtime["credential_env"].update(options.pop("credential_env", {}))
        validate_task_runtime(self.runtime)
        for name, value in options.get("env", {}).items():
            if (name in self.runtime["env"] or name.startswith(("HG_AGENT_", "HG_ENV_", "HG_JUDGE_"))) and value != self.runtime["env"].get(name):
                raise ValueError(f"executor env conflicts with native task configuration: {name}")
        options["pass_env"] = list(dict.fromkeys([
            *options.get("pass_env", ()), *self.runtime["credential_env"].values(),
            "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]))
        self.client = TaskClient(**options)
        self.context = {"experiment_id": context.get("run_id") or "harnessgrad",
                        "evaluation_id": str(uuid.uuid4()), "round": context.get("round_no", 0)}

    def validate_evaluation(self, **options):
        from harnessgrad.execution import slots
        for key in ("task_budget_context", "diagnostic_authorization", "visual_evidence"):
            if options.get(key):
                raise ValueError(f"Orbit adapter does not support {key}; use the native executor")
        if not options.get("sandbox", True):
            raise ValueError("Orbit requires the native sandbox")
        if slots.current() is not None:
            raise ValueError("Orbit owns resource admission; omit HarnessGrad --gpu-budget")

    def _ticket(self, payload, task_id, *, directory=None):
        return self.client.prepare(adapter="harnessgrad", worker=__name__ + ":run",
            payload={**payload, "runtime": self.runtime}, context={**self.context, "task_id": task_id, "attempt": str(uuid.uuid4())},
            directory=directory)

    def observe(self, envs, tasks, *, run_id):
        if not any((envs or {}).get(t["task_id"], {}).get("kind") == "exec" for t in tasks):
            return {}
        ticket = self._ticket({"operation": "observe", "envs": envs, "tasks": tasks,
                               "run_id": run_id}, "environment-observation")
        return self.client.execute(ticket)["result"]

    def prepare(self, repo, task, **options):
        from eval.run.runner import run_one
        from harnessgrad.trusted_runner import _tree_sha
        unsupported = {k for k, v in options.items() if k not in OPTIONS and v is not None}
        if unsupported:
            raise ValueError("unsupported cross-process options: " + ", ".join(sorted(unsupported)))
        options = {k: v for k, v in options.items() if k in OPTIONS}
        if options.get("sandbox", True) is not True:
            raise ValueError("Orbit requires the native sandbox")
        repo = Path(repo).resolve()
        inspect.signature(run_one).bind(repo, task, **options)
        directory = self.client.directory()
        options["_private_paths"] = [*options.get("_private_paths", ()), directory]
        options["run_id"] = options.get("run_id") or self.context["experiment_id"]
        payload = json.loads(json.dumps({"operation": "trial", "harness": str(repo),
            "harness_sha256": _tree_sha(repo), "task": task, "options": options},
            default=_json, allow_nan=False))
        return self._ticket(payload, task["task_id"], directory=directory)

    def __call__(self, repo, task, **options):
        from eval.observe import trial_dispatch
        ticket = self.prepare(repo, task, **options)
        try:
            native = self.client.execute(ticket)["result"]
        except TaskError as exc:
            trial_dispatch.mark("unknown")
            return {"task_id": task["task_id"], "invalid": {
                "stage": "external task execution", "service": None, "detail": str(exc)},
                "orbit": {"run_id": exc.run_id, "request_id": ticket.read()["request_id"]}}
        trial_dispatch.mark(native["dispatch"])
        return native["result"]

    def cancel(self):
        self.client.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.client.close()


def create_executor(config, *, context):
    return HarnessGradExecutor(config, context=context)


def run(payload, runtime):
    from harnessgrad.execution.trial_executor import use_task_runtime
    with use_task_runtime(payload["runtime"]):
        return _run_native(payload, runtime)


def _run_native(payload, runtime):
    from eval.run.runner import run_one, _observations_for
    if payload["operation"] == "observe":
        return _observations_for(payload["envs"], payload["tasks"], run_id=payload["run_id"])
    from harnessgrad.trusted_runner import _tree_sha
    from eval.run.integrity import content_sha, PLATFORM_ROOT
    from eval.containers.sandbox import envelope
    from eval.observe import trial_dispatch
    repo = Path(payload["harness"])
    if _tree_sha(repo) != payload["harness_sha256"]:
        raise ValueError("candidate changed after submission")
    platform_sha = content_sha(PLATFORM_ROOT)
    cpus, memory = runtime["cpus"], int(runtime["mem_gb"] * 1024)
    os.environ["HG_SANDBOX_CPUS"] = str(cpus)
    os.environ["HG_SANDBOX_MEMORY_MB"] = str(memory)
    os.environ["HARNESSGRAD_WORK_ROOT"] = str(repo)
    limits = envelope(limits={"cpus": cpus, "memory": f"{memory}M",
                              "pids": int(os.environ.get("HG_SANDBOX_PIDS", "1024"))})
    if not limits["applied"]:
        raise ValueError("native limits unavailable: " + limits.get("reason", "unknown"))
    options = dict(payload["options"])
    if options.get("recordings_root") is not None:
        options["recordings_root"] = Path(options["recordings_root"])
    options["_private_paths"] = tuple(Path(p) for p in options.get("_private_paths", ()))
    observed = {}
    marker = trial_dispatch.enter(observed)
    try:
        result = run_one(repo, payload["task"], **options)
    finally:
        trial_dispatch.leave(marker)
    if _tree_sha(repo) != payload["harness_sha256"] or content_sha(PLATFORM_ROOT) != platform_sha:
        raise ValueError("candidate or native platform changed during execution")
    return {"result": result, "dispatch": observed.get("status", "unknown"),
            "subject_limits": limits, "harness_sha256": payload["harness_sha256"]}
