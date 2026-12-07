"""Offline controls through native framework entrypoints and real Orbit Runs.

Run with a prepared Python 3.12+ and a private Orbit daemon. No model calls.
Artifacts and generated source projects live only under --output.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


def command(argv, *, cwd=None, env=None, log=None):
    result = subprocess.run(list(map(str, argv)), cwd=cwd, env=env, text=True,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=900)
    if log:
        Path(log).write_text(result.stdout + "\n" + result.stderr)
    if result.returncode:
        raise RuntimeError(f"{argv[0]} exited {result.returncode}; {log or result.stderr[-4000:]}")
    return result.stdout


def initialize(project):
    command(["git", "init", "-b", "fixture", project])
    command(["git", "-C", project, "add", "."])
    command(["git", "-C", project, "-c", "user.name=Orbit Control", "-c",
             "user.email=control@example.invalid", "commit", "-qm", "offline fixture"])


def write(path, value):
    Path(path).write_text(json.dumps(value, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--harnessgrad", type=Path, required=True)
    parser.add_argument("--flashrsi", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--orbit", nargs="+", default=["orbit"])
    parser.add_argument("--image", help="prepared Python image with PyYAML; otherwise build offline through Orbit")
    parser.add_argument("--supplied-context-image", help="offline image for the native FlashRSI container/bootstrap/proxy control")
    parser.add_argument("--harnessgrad-resume", action="store_true", help="resume from a completed native round and compare the added round")
    parser.add_argument("--sdk", type=Path, help="installed SDK import root; defaults to the source package")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    args.output.mkdir(parents=True, exist_ok=False)
    output = args.output.resolve()
    sdk = args.sdk.resolve() if args.sdk else root / "packages/orbit/assets/python"
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONPATH": str(sdk)}
    env.pop("HG_AGENT_MAX_STEPS", None)
    env.update(HG_AGENT_MODEL="parent-model", HG_AGENT_BACKEND="openai",
               HG_AGENT_BASE_URL="http://offline-control.invalid/v1",
               HG_AGENT_MAX_OUTPUT_TOKENS="1234", HG_AGENT_THINKING="low")
    def orbit(*parts):
        return command([*args.orbit, *parts], env=env)
    resources = json.loads(orbit("resources", "--json"))
    previous_runs = {run["id"] for run in json.loads(orbit("ps", "-a", "--json"))}
    write(output / "resources-before.json", resources)
    print("Resources inspected; 1 CPU per task, no GPUs; HarnessGrad uses 1 GiB, FlashRSI uses "
          + ("3 GiB." if args.supplied_context_image else "1 GiB."), flush=True)
    image = args.supplied_context_image or args.image
    if image is None:
        import yaml
        project = output / "image"
        project.mkdir()
        shutil.copytree(Path(yaml.__file__).parent, project / "yaml",
                        ignore=shutil.ignore_patterns("__pycache__", "*.so"))
        (project / "Dockerfile").write_text("FROM python:3.12-slim\nCOPY yaml /usr/local/lib/python3.12/site-packages/yaml\n")
        initialize(project)
        build = json.loads(orbit("run", "--project", project, "--dockerfile", project / "Dockerfile",
                        "--cpus", "1", "--mem", "1", "--timeout", "5", "--wait", "--json",
                        "--", "python", "-c", "import yaml; print(yaml.__version__)"))
        if isinstance(build, list):
            build = build[0]
        assert build["state"] == "succeeded" and build["cleanup"] == "done"
        image = build["image"]
        write(output / "image-run.json", build)
    print("Prepared image:", image, flush=True)

    hg = args.harnessgrad.resolve()
    config = {"project": str(hg), "python": sys.executable,
              "work_root": str(output / "hg-tasks"), "orbit": args.orbit,
              "cpus": 1, "mem": 1, "timeout": 3}
    write(output / "hg-executor.json", config)
    harness = output / "harness"
    shutil.copytree(root / "examples/rsi/harnessgrad_control", harness)
    hg_base = [sys.executable, "-B", "-m", "harnessgrad.cli", "run", "--dataset", "demo",
               "--harness-path", harness, "--sampling", "all", "--tasks", "t01,t02",
               "--rounds", "1", "--jobs", "2", "--agent-backend", "mock",
               "--agent-model", "driver-model", "--side", "train",
               "--method-entrypoint", f"{sys.executable} {hg / 'methods/raise_step_cap/run.py'}",
               "--no-summary", "--fail-on-incomplete"]
    for backend in ("native", "orbit"):
        extra = (["--trial-executor", "orbit_tasks.adapters.harnessgrad:create_executor",
                  "--trial-executor-config", output / "hg-executor.json"] if backend == "orbit" else [])
        command([*hg_base, "--run-id", f"hg-{backend}", "--runs-root", output / "hg-runs",
                 "--work-root", output / f"hg-work-{backend}", *extra], cwd=hg, env=env,
                log=output / f"hg-{backend}.log")
        print("HarnessGrad native driver finished:", backend, flush=True)
    curves = {}
    for backend in ("native", "orbit"):
        curve = next((output / "hg-runs" / f"hg-{backend}").rglob("curve.jsonl"))
        points = [json.loads(line) for line in curve.read_text().splitlines() if line]
        assert len(points) == 2, points
        assert [point["score"] for point in points] == [0, 1], points
        assert all(point["n_invalid"] == point["n_timeout"] == point["n_harness_failed"] == 0
                   and point["n_scored"] == 2 for point in points), points
        curves[backend] = points
    assert [point["per_task"] for point in curves["native"]] == [point["per_task"] for point in curves["orbit"]]
    write(output / "hg-curves.json", curves)
    if args.harnessgrad_resume:
        resumed = {}
        for backend in ("native", "orbit"):
            extra = (["--trial-executor", "orbit_tasks.adapters.harnessgrad:create_executor",
                      "--trial-executor-config", output / "hg-executor.json"] if backend == "orbit" else [])
            command([*hg_base, "--run-id", f"hg-{backend}", "--runs-root", output / "hg-runs",
                     "--work-root", output / f"hg-work-{backend}", "--rounds", "2", "--resume", *extra],
                    cwd=hg, env=env, log=output / f"hg-{backend}-resume.log")
            curve = next((output / "hg-runs" / f"hg-{backend}").rglob("curve.jsonl"))
            resumed[backend] = [json.loads(line) for line in curve.read_text().splitlines() if line]
            assert len(resumed[backend]) == 3
            assert resumed[backend][:2] == curves[backend]
            assert resumed[backend][-1]["n_invalid"] == 0
        assert [point["per_task"] for point in resumed["native"]] == [point["per_task"] for point in resumed["orbit"]]
        write(output / "hg-resumed-curves.json", resumed)
        print("HarnessGrad completed-round resume passed", flush=True)

    flash = output / "flash-project"
    flash.mkdir()
    shutil.copytree(args.flashrsi.resolve() / "flashrsi", flash / "flashrsi",
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    shutil.copytree(root / "examples/rsi/flashrsi_control", flash / "flashrsi/orbit_control")
    initialize(flash)
    results = {}
    for backend in ("native", "orbit"):
        config = {"run": {"output_dir": str(output / f"flash-{backend}")},
                  "benchmark": {"name": "orbit_questions"},
                  "agent": {"name": "orbit_control", "llm": {"model_name": "offline"}},
                  "algorithm": {"name": "opro", "max_steps": 1, "num_candidates": 1,
                                "worker": {"type": "agent", "name": "orbit_worker_control",
                                           "llm": {"model_name": "offline"}}}}
        if args.supplied_context_image:
            config["benchmark"]["name"] = "searchqa"
            config["agent"].update(name="orbit_context_control", container_image=image,
                                  llm={"model_name": "offline", "base_url": "http://model.invalid/v1"})
        if backend == "orbit":
            config["execution"] = {"factory": "orbit_tasks.adapters.flashrsi:create_executor",
                "options": {"project": str(flash), "work_root": str(output / "flash-tasks"),
                            "image": image, "network": False, "orbit": args.orbit,
                            "cpus": 1, "mem": 1, "timeout": 2, "experiment_id": "flash-control"}}
            if args.supplied_context_image:
                options = config["execution"]["options"]
                options.pop("image")
                options.pop("network")
                options.update(backend="process", python=sys.executable, mem=3, timeout=5)
        path = output / f"flash-{backend}.json"
        write(path, config)
        argv = [sys.executable, "-B", "-m", "flashrsi.orbit_control.fixture", "run", "--config", path]
        if args.supplied_context_image:
            argv.append("--supplied-context")
        if args.supplied_context_image and backend == "native":
            spec = {"backend": "process", "project": str(flash), "command": list(map(str, argv)),
                    "resources": {"cpus": 1, "memGB": 3, "gpus": 0}, "timeoutMin": 10,
                    "name": "native FlashRSI environment control", "group": "rsi-context-control"}
            write(output / "native-control.json", spec)
            native = json.loads(orbit("submit", output / "native-control.json", "--wait", "--json"))
            if isinstance(native, list):
                native = native[0]
            assert native["state"] == "succeeded" and native["cleanup"] == "done", native
            assert native["lease"]["state"] == "released", native
            write(output / "native-control-run.json", native)
        else:
            command(argv, cwd=flash, env=env, log=output / f"flash-{backend}.log")
        result = next((output / f"flash-{backend}").glob("*/result.json"))
        results[backend] = json.loads(result.read_text())
        assert results[backend]["status"] == "finished" and results[backend]["test_score"] == 1
        print("FlashRSI native CLI + OPRO finished:", backend, flush=True)
    write(output / "flash-results.json", results)
    runs = json.loads(orbit("ps", "-a", "--json"))
    checked = []
    for row in runs:
        if row["id"] in previous_runs:
            continue
        run = json.loads(orbit("show", row["id"], "--json"))["run"]
        if run["spec"]["tags"].get("task.adapter") not in ("harnessgrad", "flashrsi"):
            continue
        assert run["state"] == "succeeded" and run["cleanup"] == "done", run
        assert run["lease"]["state"] == "released", run
        receipt = json.loads(orbit("artifact", run["id"], "task/result.json"))
        assert receipt["status"] == "completed"
        if receipt["adapter"] == "harnessgrad":
            assert receipt["result"]["dispatch"] == "dispatched"
            assert not receipt["result"]["result"].get("invalid")
            assert receipt["result"]["result"]["exit_code"] == 0
            trace = [json.loads(line) for line in receipt["result"]["result"]["trace"].splitlines() if line]
            observed = next(item["runtime"] for item in trace if item.get("event") == "offline runtime configuration")
            assert observed == {"HG_AGENT_MODEL": "driver-model", "HG_AGENT_BACKEND": "mock",
                "HG_AGENT_BASE_URL": "http://offline-control.invalid/v1",
                "HG_AGENT_MAX_OUTPUT_TOKENS": "1234", "HG_AGENT_THINKING": "low"}, observed
        elif args.supplied_context_image:
            assert any(message.get("type") == "OfflineBoundaryControl"
                       and message["disallowed_origin_status"] == 403
                       and message["working_dir"] == "/task"
                       for message in receipt["result"]["messages"]), receipt
            for resource in ("container", "network", "volume"):
                assert not command(["docker", resource, "ls", "-q", "--filter",
                                    f"label=orbit.parent={run['id']}"]).strip()
        checked.append({"run_id": run["id"], "adapter": receipt["adapter"],
                        "context": receipt["context"], "cleanup": run["cleanup"]})
    assert sum(r["adapter"] == "harnessgrad" for r in checked) == (6 if args.harnessgrad_resume else 4), checked
    assert sum(r["adapter"] == "flashrsi" for r in checked) == 5, checked
    after = json.loads(orbit("resources", "--json"))
    write(output / "resources-after.json", after)
    write(output / "summary.json", {"status": "passed", "evidence": "offline-native-framework-control",
                                    "model_calls": 0, "runs": checked})
    print("Both native framework entrypoints passed:", output, flush=True)


if __name__ == "__main__":
    main()
