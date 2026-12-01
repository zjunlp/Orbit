"""Delegate an experiment to upstream HarnessGrad using Orbit's native Run backend."""
import json
import os
from pathlib import Path
import signal
import sys


def interrupted(signum, _frame):
    raise KeyboardInterrupt(f"Orbit stopped the experiment (signal {signum})")


def main():
    if sys.version_info < (3, 12):
        raise ValueError("HarnessGrad requires Python 3.12+; select it with --python")
    root = Path.cwd()
    if not (root / "driver.py").is_file() or not (root / "harnessgrad/cli.py").is_file():
        raise ValueError("--project must point to the HarnessGrad repository root")
    output = Path(os.environ["ORBIT_OUTPUT"]) / "harnessgrad"
    output.mkdir(parents=True, exist_ok=True)
    runs, work = output / "runs", output / "work"
    sys.path.insert(0, str(root))
    from harnessgrad.cli import _expand_preset, main as harnessgrad_main
    from harnessgrad.entrypoints.experiment_config import expand_experiment_argv
    from harnessgrad.entrypoints.run_parser import build_parser

    raw = _expand_preset(sys.argv[1:])
    expanded = expand_experiment_argv(raw)
    args = raw if expanded is None else expanded
    parser = build_parser()
    parser.allow_abbrev = False
    parsed = parser.parse_args(args)
    if not parsed.sandbox:
        raise ValueError("Orbit's HarnessGrad bridge requires the native sandbox")
    if parsed.resume:
        raise ValueError("--resume needs the original workspace; use an explicit native RunSpec")
    jobs = getattr(parsed, "jobs", 1)
    if jobs < 1:
        raise ValueError("--jobs must be positive")
    cpus = float(os.environ["ORBIT_RUN_CPUS"]) / jobs
    memory_mb = int(float(os.environ["ORBIT_RUN_MEM_GB"]) * 1024 / jobs)
    if cpus < 0.01 or memory_mb < 16:
        raise ValueError("the Orbit lease is too small for this many HarnessGrad jobs")
    os.environ["HG_SANDBOX_CPUS"] = str(cpus)
    os.environ["HG_SANDBOX_MEMORY_MB"] = str(memory_mb)
    pids = int(os.environ.get("HG_SANDBOX_PIDS", "1024"))
    if pids < 1:
        raise ValueError("HG_SANDBOX_PIDS must be positive")
    from eval.containers.sandbox import envelope
    limits = envelope(limits={"cpus": cpus, "memory": f"{memory_mb}M", "pids": pids})
    if not limits["applied"]:
        raise ValueError("native resource limits unavailable: " + limits.get("reason", "unknown"))
    managed = {"--runs-root", "--work-root", "--summary-dir", "--jobs"}
    forwarded = []
    i = 0
    while i < len(args):
        option = args[i].split("=", 1)[0]
        if option in managed:
            i += 1 if "=" in args[i] else 2
            continue
        if option != "--fail-on-incomplete":
            forwarded.append(args[i])
        i += 1
    forwarded.extend(["--runs-root", str(runs), "--work-root", str(work),
                      "--jobs", str(jobs), "--fail-on-incomplete"])
    receipt = {"schema": "orbit.harnessgrad/1", "orbit_run_id": os.environ["ORBIT_RUN_ID"],
               "runs": "harnessgrad/runs", "work": "harnessgrad/work", "jobs": jobs,
               "subject_limits": limits, "exit_code": None}
    receipt_path = output / "execution.json"
    receipt_path.write_text(json.dumps(receipt, indent=2) + "\n")
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, interrupted)
    code = 1
    try:
        code = harnessgrad_main(["run", *forwarded])
        return code
    finally:
        receipt["exit_code"] = code
        receipt_path.write_text(json.dumps(receipt, indent=2) + "\n")


if __name__ == "__main__":
    raise SystemExit(main())
