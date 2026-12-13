"""Run one official Harbor Trial inside an Orbit process Run.

Usage: <harbor python> -I orbit_harbor_trial.py <request.json>

Orbit owns scheduling, the lease, cleanup and validity; this file only hands the request to Harbor's
own `Trial.create()` / `trial.run()` and writes a summary next to Harbor's `result.json`. It never
retries, never changes the runtime and never decides a score. Containers that Harbor starts go
through Orbit's docker shim, which labels them and binds GPUs to the run's lease.
"""

import asyncio
import json
import os
import signal
import sys
import traceback
from pathlib import Path

SUMMARY = "orbit-harbor.json"


def _summary(request: dict, trial_dir: Path, **fields) -> None:
    trial_dir.mkdir(parents=True, exist_ok=True)
    out = {"schema": "orbit.harbor-trial/1", "trialName": request["trialName"], **fields}
    (trial_dir / SUMMARY).write_text(json.dumps(out, indent=2) + "\n")


def _trials_dir(request: dict) -> Path:
    """A relative trials directory lives in the Run's output, so Orbit archives it."""
    path = Path(request["trialsDir"])
    return path if path.is_absolute() else Path(os.environ["ORBIT_OUTPUT"]) / path


def _runtime() -> dict:
    import harbor

    info = {"python": sys.version.split()[0], "harbor": getattr(harbor, "__version__", None)}
    try:
        from importlib.metadata import version

        info["harbor"] = info["harbor"] or version("harbor")
    except Exception:
        pass
    return info


async def _run(request: dict) -> dict:
    from harbor.models.trial.config import (
        AgentConfig,
        EnvironmentConfig,
        TaskConfig,
        TrialConfig,
    )
    from harbor.models.trial.error_policy import ERROR_POLICIES
    from harbor.trial.trial import Trial

    agent = request["agent"]
    env = {name: os.environ[name] for name in agent.get("passEnv", []) if name in os.environ}
    config = TrialConfig(
        task=TaskConfig(path=Path(request["taskPath"])),
        trial_name=request["trialName"],
        trials_dir=_trials_dir(request),
        agent=AgentConfig(
            name=agent["name"],
            model_name=agent.get("model"),
            env=env,
            kwargs=agent.get("kwargs", {}),
            override_timeout_sec=agent.get("overrideTimeoutSec"),
        ),
        # Orbit removes the run's containers, networks and volumes by label once the Run ends; Harbor's
        # delete=True would also remove the images it built and rebuild them for every trial.
        environment=EnvironmentConfig(type="docker", delete=request.get("deleteImages", False)),
    )
    trial = await Trial.create(config)
    result = await trial.run()
    exc = result.exception_info
    rewards = result.verifier_result.rewards if result.verifier_result else None
    return {
        "verifierMode": (
            result.verifier_environment_mode.value if result.verifier_environment_mode else None
        ),
        "rewards": rewards,
        "exception": (
            {
                "type": exc.exception_type,
                "message": exc.exception_message[-2000:],
                # Orbit treats exception types Harbor does not classify as untrusted.
                "known": exc.exception_type in ERROR_POLICIES,
                "policy": {
                    "shouldGrade": exc.policy.should_grade,
                    "hasValidReward": exc.policy.has_valid_reward,
                },
            }
            if exc
            else None
        ),
        "steps": len(result.step_results or []),
    }


def main() -> int:
    request = json.loads(Path(sys.argv[1]).read_text())
    trial_dir = _trials_dir(request) / request["trialName"]

    def stop(_signum, _frame):
        # Harbor records a cancellation and stops its environments on KeyboardInterrupt.
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    runtime = _runtime()
    try:
        outcome = asyncio.run(_run(request))
    except KeyboardInterrupt:
        _summary(request, trial_dir, runtime=runtime, state="cancelled")
        return 130
    except Exception as e:
        _summary(
            request,
            trial_dir,
            runtime=runtime,
            state="runner_error",
            error=f"{type(e).__name__}: {e}"[-2000:],
            traceback=traceback.format_exc()[-8000:],
        )
        return 1
    _summary(request, trial_dir, runtime=runtime, state="finished", **outcome)
    return 0


if __name__ == "__main__":
    sys.exit(main())
