"""Real Run controls for complete submission identity and native driver cancellation."""
import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time

from rsi_e2e import command, initialize, write


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--harnessgrad", type=Path, required=True)
    parser.add_argument("--orbit", nargs="+", default=["orbit"])
    parser.add_argument("--sdk", type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    output = args.output.resolve()
    root = Path(__file__).resolve().parents[1]
    sdk = args.sdk.resolve() if args.sdk else root / "packages/orbit/assets/python"
    sys.path.insert(0, str(sdk))
    from orbit_tasks import TaskClient, TaskConflict, TaskError, Ticket
    project = output / "project"
    project.mkdir()
    (project / "fixture.py").write_text('''import os,time
from pathlib import Path
def run(payload,runtime):
    if payload.get("wait"):
        (Path(runtime["directory"])/"ready").touch()
        time.sleep(90)
    return {"configured":os.environ.get("CONFIG_VALUE")}
''')
    initialize(project)
    def orbit(*parts):
        return json.loads(command([*args.orbit, *parts]))
    previous_runs = {row["id"] for row in orbit("ps", "-a", "--limit", "1000", "--json")}
    def client(value="A"):
        return TaskClient(project=project, work_root=output / "inputs", orbit=args.orbit,
                          cpus=1, mem=1, timeout=2, env={"CONFIG_VALUE": value})
    def prepare(c, wait=False):
        return c.prepare(adapter="review-control", worker="fixture:run", payload={"wait": wait},
            context={"experiment_id": "rsi-review-regression", "evaluation_id": "identity",
                     "task_id": "wait" if wait else "echo", "attempt": "1"})
    def conflicting(c, ticket):
        try:
            c.execute(ticket)
            raise AssertionError("changed configuration returned an old result")
        except TaskConflict:
            pass
        c.close()
    with client() as c:
        ticket = prepare(c)
        original = c.execute(ticket)
    assert original["result"] == {"configured": "A"}
    data = ticket.read()
    changed = output / "changed-ticket.json"
    variants = {"env": {"CONFIG_VALUE": "B"}, "resources": {"cpus": 2, "memGB": 1, "gpus": 0},
                "command": [sys.executable, "-c", "pass"], "timeoutMin": 3,
                "network": False, "passEnv": ["PATH"]}
    for field, value in variants.items():
        for legacy in (False, True):
            altered = json.loads(json.dumps(data))
            altered["spec"][field] = value
            if legacy:
                altered.pop("payload_digest")
            changed.write_text(json.dumps(altered))
            with client() as c:
                conflicting(c, Ticket(changed))
    legacy = dict(data)
    legacy.pop("payload_digest")
    changed.write_text(json.dumps(legacy))
    with client() as c:
        assert c.execute(Ticket(changed))["run_id"] == original["run_id"]
    with client("B") as c:
        assert c.execute(prepare(c))["result"] == {"configured": "B"}
    with client() as c:
        native_call = c._call
        def lost(*parts, **kwargs):
            result = native_call(*parts, **kwargs)
            if parts[0] == "submit" and "--plan" not in parts:
                raise TaskError("injected lost response after real submission")
            return result
        c._call = lost
        assert c.execute(prepare(c))["result"] == {"configured": "A"}
    with client() as owner:
        pending = prepare(owner, wait=True)
        running = owner.submit(pending)
        deadline = time.monotonic() + 60
        while not (pending.path.parent / "ready").exists():
            assert time.monotonic() < deadline, "native control did not start"
            time.sleep(0.2)
        altered = pending.read()
        altered.pop("payload_digest")
        altered["spec"]["env"]["CONFIG_VALUE"] = "B"
        changed.write_text(json.dumps(altered))
        with client() as intruder:
            conflicting(intruder, Ticket(changed))
        assert orbit("show", running["id"], "--json")["run"]["state"] == "running"
        owner.cancel(running["id"])
    print("Full configuration conflicts, legacy recovery, lost response and active Run ownership passed", flush=True)

    hg = args.harnessgrad.resolve()
    harness = output / "harness"
    shutil.copytree(root / "examples/rsi/harnessgrad_control", harness)
    actor = harness / "agent.py"
    actor.write_text(actor.read_text().replace("import argparse", "import argparse\nimport time")
                     .replace("        for step in range(MAX_STEPS):", "        trace.flush()\n        time.sleep(90)\n        for step in range(MAX_STEPS):"))
    config = output / "executor.json"
    write(config, {"project": str(hg), "python": sys.executable, "work_root": str(output / "hg-tasks"),
                   "orbit": args.orbit, "cpus": 1, "mem": 1, "timeout": 3})
    argv = [sys.executable, "-B", "-m", "harnessgrad.cli", "run", "--dataset", "demo",
        "--harness-path", str(harness), "--sampling", "all", "--tasks", "t01,t02", "--rounds", "0",
        "--jobs", "2", "--agent-backend", "mock", "--agent-model", "cancellation-control",
        "--side", "train", "--run-id", "hg-driver-cancel", "--runs-root", str(output / "hg-runs"),
        "--work-root", str(output / "hg-work"), "--no-summary", "--fail-on-incomplete",
        "--trial-executor", "orbit_tasks.adapters.harnessgrad:create_executor",
        "--trial-executor-config", str(config)]
    with (output / "driver-cancel.log").open("w") as log:
        driver = subprocess.Popen(argv, cwd=hg, env={**os.environ, "PYTHONPATH": str(sdk)}, stdout=log, stderr=log)
        try:
            deadline = time.monotonic() + 90
            while True:
                assert driver.poll() is None, "driver exited before cancellation control"
                rows = [r for r in orbit("ps", "-a", "-g", "hg-driver-cancel", "--json") if r["id"] not in previous_runs]
                if len(rows) == 2 and all(row["state"] == "running" for row in rows):
                    break
                assert time.monotonic() < deadline, "parallel tasks did not start"
                time.sleep(0.5)
            driver.send_signal(signal.SIGINT)
            assert driver.wait(timeout=30) != 0
        finally:
            if driver.poll() is None:
                for row in orbit("ps", "-g", "hg-driver-cancel", "--json"):
                    command([*args.orbit, "cancel", row["id"]])
                driver.terminate()
                driver.wait(timeout=30)
    rows = [r for r in orbit("ps", "-a", "-g", "hg-driver-cancel", "--json") if r["id"] not in previous_runs]
    assert len(rows) == 2 and all(r["state"] == "cancelled" for r in rows), rows
    retained = []
    for group in ("rsi-review-regression", "hg-driver-cancel"):
        for run in orbit("ps", "-a", "-g", group, "--json"):
            if run["id"] in previous_runs:
                continue
            assert run["cleanup"] == "done" and (not run["lease"] or run["lease"]["state"] == "released")
            retained.append({"id": run["id"], "state": run["state"], "cleanup": run["cleanup"]})
    assert len(retained) == 6, retained
    write(output / "summary.json", {"status": "passed", "runs": retained, "conflict_variants": len(variants) * 2,
                                    "driver_parallel_cancellation": "passed"})
    print("Native parallel driver cancellation and cleanup passed", flush=True)


if __name__ == "__main__":
    main()
