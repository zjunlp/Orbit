"""Real Run retry, cancellation, timeout, child cleanup and corrupted-input checks."""
import argparse
import asyncio
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

from rsi_e2e import command, initialize, write


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--orbit", nargs="+", default=["orbit"])
    parser.add_argument("--sdk", type=Path, help="installed SDK import root")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    output = args.output.resolve()
    root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(args.sdk.resolve() if args.sdk else root / "packages/orbit/assets/python"))
    from orbit_tasks import TaskClient, TaskError
    project = output / "project"
    project.mkdir()
    shutil.copyfile(root / "examples/rsi/lifecycle.py", project / "lifecycle.py")
    initialize(project)
    records = []
    def client(timeout=1):
        return TaskClient(project=project, work_root=output / "inputs", orbit=args.orbit,
                          cpus=1, mem=1, timeout=timeout)
    def prepare(c, action):
        return c.prepare(adapter="lifecycle-control", worker="lifecycle:run", payload={"action": action, "value": "native"},
             context={"experiment_id": "rsi-lifecycle", "evaluation_id": action, "task_id": action, "attempt": "1"})
    def checked(c, run_id, state):
        run = c.wait(run_id)
        assert run["state"] == state, run
        assert run["lease"] is None or run["lease"]["state"] == "released", run
        for resource in ("container", "network", "volume"):
            ids = command(["docker", resource, "ls", "-q", "--filter", f"label=orbit.parent={run_id}"]).strip()
            assert not ids, (run_id, resource, ids)
        records.append({"run_id": run_id, "state": state, "cleanup": run["cleanup"]})
        print(state, run_id, "cleanup confirmed", flush=True)
        return run
    with client() as c:
        ticket = prepare(c, "echo")
        first = c.submit(ticket)
        again = c.submit(ticket)
        assert first["id"] == again["id"]
        assert c.lookup(ticket.read()["request_id"])["id"] == first["id"]
        assert c.collect(first["id"], ticket)["result"] == {"value": "native"}
        checked(c, first["id"], "succeeded")
    with client() as c:
        ticket = prepare(c, "echo")
        native_call = c._call
        def lose_ack(*a, **kw):
            result = native_call(*a, **kw)
            if a[0] == "submit" and "--plan" not in a:
                raise TaskError("injected lost acknowledgement after real submission")
            return result
        c._call = lose_ack
        receipt = c.execute(ticket)
        checked(c, receipt["run_id"], "succeeded")
    for action in ("cancel", "timeout", "fail"):
        with client(0.4 if action == "timeout" else 2) as c:
            ticket = prepare(c, action)
            run = c.submit(ticket)
            ready = ticket.path.parent / "ready.json"
            deadline = time.monotonic() + 90
            while not ready.exists():
                if time.monotonic() > deadline:
                    raise RuntimeError("child control did not start")
                time.sleep(0.5)
            if action == "cancel":
                c.cancel(run["id"])
            checked(c, run["id"], "cancelled" if action == "cancel" else "failed")
            children = json.loads(ready.read_text())
            for resource in ("container", "network", "volume"):
                inspected = subprocess.run(["docker", resource, "inspect", children[resource]],
                                           capture_output=True, text=True, timeout=10)
                assert inspected.returncode != 0 and any(message in inspected.stderr.lower()
                    for message in ("no such", "not found")), inspected.stderr
            pid = children["pid"]
            stat = Path(f"/proc/{pid}/stat")
            assert not stat.exists() or stat.read_text().split(") ", 1)[1].startswith("Z")
    with client() as c:
        ticket = prepare(c, "echo")
        (ticket.path.parent / "request.json").write_text("{}")
        run = c.submit(ticket)
        checked(c, run["id"], "failed")
        try:
            c.collect(run["id"], ticket)
            raise AssertionError("corrupt input produced a result")
        except TaskError:
            pass
    with client() as c:
        ticket = prepare(c, "cancel")
        run = c.submit(ticket)
        c.cancel(run["id"])
        checked(c, run["id"], "cancelled")
    async def cancelled_coroutine():
        with client(2) as c:
            ticket = prepare(c, "cancel")
            job = asyncio.create_task(c.execute_async(ticket))
            ready = ticket.path.parent / "ready.json"
            deadline = time.monotonic() + 90
            while not ready.exists():
                if job.done():
                    await job
                if time.monotonic() > deadline:
                    job.cancel()
                    await job
                await asyncio.sleep(0.2)
            job.cancel()
            try:
                await job
                raise AssertionError("async cancellation was swallowed")
            except asyncio.CancelledError:
                pass
            checked(c, c.runs[-1], "cancelled")
    asyncio.run(cancelled_coroutine())
    write(output / "summary.json", {"status": "passed", "runs": records,
                                    "lost_ack": "injected after a real daemon submission"})


if __name__ == "__main__":
    main()
