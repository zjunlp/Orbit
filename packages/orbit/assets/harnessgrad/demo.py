"""Reproducible offline HarnessGrad controller using Orbit only for native tasks.

The two scores are an explicit scripted positive control, not model capability evidence.
"""
import argparse
from datetime import datetime, timezone
import inspect
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

from orbit_harnessgrad import OrbitTrialExecutor


def write_json(path, value):
    pending = path.with_suffix(".tmp")
    pending.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n")
    pending.replace(path)


def cli(command, *args, check=True):
    result = subprocess.run([*command, *args], capture_output=True, text=True, timeout=120)
    if check and result.returncode:
        raise RuntimeError(result.stderr.strip() or f"Orbit {args[0]} failed")
    return result


def require(condition, detail):
    if not condition:
        raise RuntimeError(detail)


class ReportingExecutor(OrbitTrialExecutor):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.submitted = {}
        self.receipts = {}
        self.reporting = threading.Lock()

    def submit(self, repo, task, **options):
        run = super().submit(repo, task, **options)
        with self.reporting:
            self.submitted[run["id"]] = {
                "run_id": run["id"], "task_id": task["task_id"],
                "request_id": run["submission"]["requestId"],
            }
            print(f"  task {task['task_id']} -> Orbit {run['id']}", flush=True)
        return run

    def collect(self, run_id):
        receipt = super().collect(run_id)
        with self.reporting:
            self.receipts[run_id] = receipt
            print(f"  task {receipt['task_id']} finished; dispatch={receipt['dispatch']}; cleanup=done", flush=True)
        return receipt


def validate_round(native, runs, task_ids, expected_score):
    require(not native.get("invalid"), f"native invalid: {native.get('invalid')}")
    for field in ("tampered", "timeouts", "not_run", "startup_failure", "harness_failed"):
        require(not native.get(field), f"native {field}: {native.get(field)}")
    scores = native.get("per_task", {})
    require(set(scores) == set(task_ids), "native results do not cover the requested tasks")
    require(all(value == expected_score for value in scores.values()),
            f"offline control expected {expected_score} per task, got {scores}")
    require(len(runs) == len(task_ids) and {r['task_id'] for r in runs} == set(task_ids),
            "each uncached task must have exactly one Orbit Run")
    require(len({r['run_id'] for r in runs}) == len(task_ids), "task Run IDs must be distinct")
    require(all(r["state"] == "succeeded" and r["cleanup"] == "done"
                and r["lease"] == "released" and r["dispatch"] == "dispatched"
                and r["native_exit_code"] == 0 for r in runs),
            "task execution, dispatch or cleanup is incomplete")
    require(native["actor_execution"]["tasks"]["dispatched"] == len(task_ids),
            "native aggregation did not retain actual dispatch evidence")


def report(summary, output):
    rows = ["# HarnessGrad + Orbit offline integration control", "",
            "Scripted actor and scripted native method; no model calls. This proves the task interface, not RSI capability.",
            "", f"Status: **{summary['status']}**", f"Experiment group: `{summary['experiment']}`", "",
            "| Round | Native scores | Orbit Runs |", "| --- | --- | --- |"]
    for round_ in summary["rounds"]:
        rows.append(f"| {round_['round']} | {round_.get('scores', {})} | "
                    + ", ".join(f"`{r['run_id']}`" for r in round_["runs"]) + " |")
    if summary.get("error"):
        rows.extend(["", "Failure: " + summary["error"]])
    rows.extend(["", "HarnessGrad owns the method, candidates, rounds and native grading.",
                 "Orbit owns the individual task Runs, resource leases, logs and cleanup.",
                 "Raw native results and task receipts are retained alongside this report and in Orbit."])
    (output / "report.md").write_text("\n".join(rows) + "\n")
    write_json(output / "summary.json", summary)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", type=Path, required=True, help="prepared HarnessGrad checkout")
    parser.add_argument("--output-root", type=Path, required=True, help="directory outside the source checkout; each call creates a new child")
    parser.add_argument("--orbit", nargs="+", default=["orbit"], help="Orbit executable (or node and its CLI path)")
    parser.add_argument("--group", default="harnessgrad-demo", help="Orbit experiment group")
    parser.add_argument("--check-only", action="store_true", help="preflight only; no task Runs or method execution")
    args = parser.parse_args(argv)
    require(sys.version_info >= (3, 12), "Run this example with the prepared Python 3.12+ environment")
    project = args.project.resolve()
    require((project / "methods/raise_step_cap/run.py").is_file(), "HarnessGrad's native raise_step_cap control is missing")
    require(not args.output_root.resolve().is_relative_to(project), "Use an output directory outside HarnessGrad")
    sys.path.insert(0, str(project))
    os.environ["HG_AGENT_BACKEND"] = "mock"
    os.environ["HG_SANDBOX_CPUS"] = "1"
    os.environ["HG_SANDBOX_MEMORY_MB"] = "1024"
    from data.demo import SCORABLE
    from data.scaffolds.registry import load_tasks
    from eval.run.runner import evaluate
    from harnessgrad.execution.method_runner import _call_entrypoint
    from harnessgrad.trusted_runner import _tree_sha
    from methods.protocol import PLATFORM_API_VERSION
    require("trial_executor" in inspect.signature(evaluate).parameters, "HarnessGrad does not expose trial_executor")
    tasks, setups, verifiers = load_tasks("demo", task_ids=["t01", "t02"])
    task_ids = [t["task_id"] for t in tasks]
    require(len(tasks) == 2, "HarnessGrad's two-task public demo fixture is missing")
    args.output_root.mkdir(parents=True, exist_ok=True)
    output = Path(tempfile.mkdtemp(prefix="demo-", dir=args.output_root.resolve()))
    base = output / "base"
    shutil.copytree(Path(__file__).parent / "demo_harness", base,
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    experiment = args.group
    summary = {"schema": "orbit.harnessgrad-demo/1", "status": "running",
               "evidence": "offline-scripted-control", "model_calls": 0,
               "created_at": datetime.now(timezone.utc).isoformat(), "experiment": experiment,
               "method": "raise_step_cap", "rounds": [], "output": str(output)}
    started = time.monotonic()
    executors = []

    def interrupted(signum, _frame):
        print("Cancelling this demo's known Orbit tasks...", file=sys.stderr, flush=True)
        for executor in executors:
            try:
                executor.cancel_all()
            except Exception as exc:
                print(f"Cancellation requires follow-up: {exc}", file=sys.stderr)
        raise KeyboardInterrupt(f"signal {signum}")

    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, interrupted)
    try:
        print("OFFLINE CONTROL: native HarnessGrad method + evaluator; real Orbit tasks; no model calls.", flush=True)
        print(f"Output: {output}", flush=True)
        request = {"schema": "orbit.harnessgrad-task/1", "harness": str(base), "task": tasks[0],
                   "context": {"experiment": experiment, "round": 0},
                   "options": {"setup": setups.get(task_ids[0]), "verifier": verifiers[task_ids[0]]}}
        write_json(output / "task.json", request)
        checked = cli(args.orbit, "harnessgrad-task", str(output / "task.json"),
                      "--project", str(project), "--python", sys.executable,
                      "--cpus", "1", "--mem", "1", "--timeout", "3", "--check", "--json", check=False)
        check = json.loads(checked.stdout)
        write_json(output / "preflight.json", check)
        require(checked.returncode == 0 and check.get("ok"), f"Preflight failed; see {output / 'preflight.json'}")
        summary["harnessgrad_commit"] = subprocess.check_output(
            ["git", "-C", str(project), "rev-parse", "HEAD"], text=True).strip()
        summary["orbit_version"] = cli(args.orbit, "--version").stdout.strip()
        if args.check_only:
            summary["status"] = "preflight_passed"
            print("PASS preflight; no tasks submitted", flush=True)
            return 0
        candidate = base
        for round_no in range(2):
            round_dir = output / f"round-{round_no}"
            round_dir.mkdir()
            candidate_sha = _tree_sha(candidate)
            entry = {"round": round_no, "candidate_sha256": candidate_sha, "runs": []}
            summary["rounds"].append(entry)
            print(f"Round {round_no}: HarnessGrad evaluates {len(tasks)} tasks; candidate={candidate_sha[7:19]}", flush=True)
            with ReportingExecutor(project=project, python=sys.executable, experiment=experiment,
                                   round_no=round_no, cpus=1, mem=1, gpus=0, timeout=3,
                                   env={"HG_AGENT_BACKEND": "mock"}, orbit=args.orbit) as executor:
                executors.append(executor)
                try:
                    native = evaluate(candidate, tasks, {tid: SCORABLE[tid] for tid in task_ids},
                                      cache={}, harness_sha=candidate_sha, run_id=output.name,
                                      setups=setups, verifiers=verifiers,
                                      round_no=round_no, jobs=2, trials=1, progress_dir=round_dir,
                                      trial_executor=executor)
                finally:
                    entry["runs"] = list(executor.submitted.values())
                    report(summary, output)
                write_json(round_dir / "native-result.json", native)
                entry["scores"] = native.get("per_task", {})
                for run_id, record in executor.submitted.items():
                    run = json.loads(cli(args.orbit, "show", run_id, "--json").stdout)["run"]
                    receipt = executor.receipts.get(run_id, {})
                    record.update(state=run["state"], cleanup=run["cleanup"],
                                  lease=(run.get("lease") or {}).get("state"), dispatch=receipt.get("dispatch"),
                                  native_exit_code=(receipt.get("result") or {}).get("exit_code"))
                    write_json(round_dir / f"{run_id}.json", receipt)
                validate_round(native, entry["runs"], task_ids, float(round_no))
            print(f"PASS round {round_no}: native scores={entry['scores']}; all task leases released", flush=True)
            report(summary, output)
            if round_no == 0:
                work = output / "method"
                work.mkdir()
                trajectory = work / "trajectory.json"
                method_request = {"platform_api_version": PLATFORM_API_VERSION, "mode": "A",
                                  "base_harness": str(candidate), "workspace": str(work),
                                  "trajectory_out": str(trajectory), "task_ids": task_ids}
                write_json(work / "request.json", method_request)
                print("HarnessGrad invokes native raise_step_cap: 32 -> 50 steps (scripted control)", flush=True)
                os.environ["HARNESSGRAD_WORK_ROOT"] = str(candidate)
                reply = _call_entrypoint(work, [sys.executable, str(project / "methods/raise_step_cap/run.py")],
                                         method_request, timeout_s=60, scratch=work, readonly=(candidate,))
                write_json(work / "reply.json", reply)
                require(not reply.get("_error") and reply.get("changed") is True, f"Native method failed: {reply}")
                steps = json.loads(trajectory.read_text())["steps"]
                require(len(steps) == 1, "Native control must propose exactly one candidate")
                candidate = Path(steps[0]["harness_dir"]).resolve()
                require(candidate.is_relative_to(work) and (candidate / "harness.json").is_file(),
                        "Native method returned an unexpected candidate path")
                require(_tree_sha(candidate) != candidate_sha, "Native method did not change the candidate")
        summary["status"] = "passed"
        print("PASS: 2 rounds, 4 independent Orbit task Runs, native method edit and scoring, all leases released.", flush=True)
        print(f"Report: {output / 'report.md'}", flush=True)
        print(f"Review: {' '.join(args.orbit)} ps -a -g {experiment}", flush=True)
        return 0
    except (Exception, KeyboardInterrupt) as exc:
        summary["status"] = "failed" if isinstance(exc, Exception) else "interrupted"
        summary["error"] = f"{type(exc).__name__}: {exc}"
        print(f"FAIL: {summary['error']}\nEvidence retained at {output}", file=sys.stderr, flush=True)
        return 1
    finally:
        summary["elapsed_seconds"] = round(time.monotonic() - started, 2)
        report(summary, output)


if __name__ == "__main__":
    raise SystemExit(main())
