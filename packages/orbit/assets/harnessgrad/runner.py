"""Delegate an experiment to upstream HarnessGrad using Orbit's native Run backend."""
import json
import os
from pathlib import Path
import signal
import sys


def interrupted(signum, _frame):
    raise KeyboardInterrupt(f"Orbit stopped the experiment (signal {signum})")


def configuration(argv):
    if sys.version_info < (3, 12):
        raise ValueError("HarnessGrad requires Python 3.12+; select it with --python")
    root = Path.cwd()
    if not (root / "driver.py").is_file() or not (root / "harnessgrad/cli.py").is_file():
        raise ValueError("--project must point to the HarnessGrad repository root")
    sys.path.insert(0, str(root))
    from harnessgrad.cli import _expand_preset
    from harnessgrad.entrypoints.experiment_config import expand_experiment_argv
    from harnessgrad.entrypoints.run_parser import build_parser

    raw = _expand_preset(argv)
    expanded = expand_experiment_argv(raw)
    args = raw if expanded is None else expanded
    parser = build_parser()
    parser.allow_abbrev = False
    parser.parse_args(args)
    from driver import _SCENARIO_ARG_DEFAULTS, _apply_scenario, load_scenario, parse_run_args
    _, parsed, explicit = parse_run_args(args, _SCENARIO_ARG_DEFAULTS)
    if parsed.scenario:
        scenario, _ = load_scenario(parsed.scenario)
        _apply_scenario(parsed, scenario, explicit)
    if not parsed.sandbox:
        raise ValueError("Orbit's HarnessGrad bridge requires the native sandbox")
    if parsed.resume:
        raise ValueError("--resume needs the original workspace; use an explicit native RunSpec")
    jobs = parsed.jobs
    if jobs < 1:
        raise ValueError("--jobs must be positive")
    cpus = float(os.environ["ORBIT_RUN_CPUS"]) / jobs
    memory_mb = int(float(os.environ["ORBIT_RUN_MEM_GB"]) * 1024 / jobs)
    if cpus < 0.01 or memory_mb < 16:
        raise ValueError("the Orbit lease is too small for this many HarnessGrad jobs")
    pids = int(os.environ.get("HG_SANDBOX_PIDS", "1024"))
    if pids < 1:
        raise ValueError("HG_SANDBOX_PIDS must be positive")
    if parsed.run_id is not None and (not parsed.run_id.strip() or parsed.run_id in (".", "..")
                                      or any(c in parsed.run_id for c in "/\\\0")):
        raise ValueError("--run-id must be a single non-empty directory name")
    return args, parsed, {"cpus": cpus, "memory": f"{memory_mb}M", "pids": pids}


def describe(argv):
    _, parsed, limits = configuration(argv)
    return {"jobs": parsed.jobs, "native_run_id": parsed.run_id, "subject_limits": limits}


def forwarded_arguments(args, runs, work, jobs, native_id):
    managed = {"--runs-root", "--work-root", "--summary-dir", "--jobs", "--run-id"}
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
                      "--jobs", str(jobs), "--run-id", native_id, "--fail-on-incomplete"])
    return forwarded


def main():
    output = Path(os.environ["ORBIT_OUTPUT"]) / "harnessgrad"
    output.mkdir(parents=True, exist_ok=True)
    runs, work = output / "runs", output / "work"
    receipt = {"schema": "orbit.harnessgrad/1", "orbit_run_id": os.environ["ORBIT_RUN_ID"],
               "runs": "harnessgrad/runs", "work": "harnessgrad/work", "exit_code": None}
    receipt_path = output / "execution.json"

    def save():
        pending = receipt_path.with_suffix(".tmp")
        pending.write_text(json.dumps(receipt, indent=2) + "\n")
        pending.replace(receipt_path)

    save()
    code = 1
    try:
        args, parsed, requested_limits = configuration(sys.argv[1:])
        native_id = parsed.run_id or os.environ["ORBIT_RUN_ID"]
        receipt.update(native_run_id=native_id, jobs=parsed.jobs,
                       curve=f"harnessgrad/runs/{native_id}/curve.jsonl")
        os.environ["HG_SANDBOX_CPUS"] = str(requested_limits["cpus"])
        os.environ["HG_SANDBOX_MEMORY_MB"] = requested_limits["memory"][:-1]
        from eval.containers.sandbox import envelope
        limits = envelope(limits=requested_limits)
        receipt["subject_limits"] = limits
        save()
        if not limits["applied"]:
            raise ValueError("native resource limits unavailable: " + limits.get("reason", "unknown"))
        forwarded = forwarded_arguments(args, runs, work, parsed.jobs, native_id)
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, interrupted)
        from harnessgrad.cli import main as harnessgrad_main
        code = harnessgrad_main(["run", *forwarded])
        return code
    except KeyboardInterrupt:
        code = 130
        raise
    except SystemExit as exc:
        code = exc.code if isinstance(exc.code, int) else (1 if exc.code else 0)
        raise
    except (ValueError, OSError, ImportError) as exc:
        code = 2
        print(f"HarnessGrad setup: {exc}", file=sys.stderr)
        return code
    finally:
        receipt["exit_code"] = code
        save()


if __name__ == "__main__":
    raise SystemExit(main())
