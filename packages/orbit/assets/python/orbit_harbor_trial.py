"""Run one official Harbor Trial inside an Orbit process Run.

Usage: <harbor python> -I orbit_harbor_trial.py <request.json> [-- <Agent argv>]

Orbit owns scheduling, the lease, cleanup and validity; this file only hands the request to Harbor's
own `Trial.create()` / `trial.run()` and writes a summary next to Harbor's `result.json`. It never
retries, never changes the runtime and never decides a score. Containers that Harbor starts go
through Orbit's docker shim, which labels them and binds GPUs to the run's lease.

A CLI Agent runs as the `orbit` connector agent: the Harness, home and credentials Orbit prepared for
this Run (`$ORBIT_AGENT_HANDOFF`) are copied into Harbor's environment, the argv Orbit rendered runs
there with Harbor's instruction, and the Agent home comes back to the Run for Orbit's own session and
trajectory evidence.
"""

import asyncio
import json
import os
import signal
import sys
import time
import traceback
from pathlib import Path

SUMMARY = "orbit-harbor.json"
CONNECTOR = "orbit"


class OrbitCancellationError(RuntimeError):
    """Harbor must not grade while the Agent could still be writing."""


def _agent_commands(command: str, remote: str) -> tuple[str, str]:
    """Give the Docker exec its own group. Cancelling the compose client alone leaves it running."""
    import shlex

    marker = shlex.quote(remote + ".pid")
    name = "orbit-" + os.urandom(16).hex()
    script = (
        f"(umask 077; set -C; printf '%s\\n' \"$$\" > {marker}) || exit 125\n"
        f"(\n{command}\n)\n"
        "status=$?\n"
        "exit \"$status\""
    )
    launch = (
        'read -ra group < /proc/$$/stat || exit 125\n'
        'prefix=()\n'
        'if [[ ${group[4]} != "$$" || ${group[5]} != "$$" ]]; then prefix=(setsid --wait); fi\n'
        'exec "${prefix[@]}" ' + shlex.join(["bash", "-c", script, name])
    )
    # The Agent can edit the PID file. Verify the launcher's random
    # argv marker and session ownership before addressing a group.
    cancel = f"""
read -r pid < {marker} || exit 1
[[ $pid =~ ^[1-9][0-9]*$ && $pid -gt 1 ]] || exit 1
# A launcher that exited during dispatch may have left live children behind.
[[ -d /proc/$pid ]] || exit 1
mapfile -d '' -t args < /proc/$pid/cmdline || exit 1
read -ra fields < /proc/$pid/stat || exit 1
[[ ${{args[3]}} = {name} && ${{fields[4]}} = "$pid" && ${{fields[5]}} = "$pid" ]] || exit 1
kill -STOP -- "-$pid" || exit 1
# A shell tool may create a new session. Freeze descendants before their
# parents exit, including children forked by a worker thread.
tree=("$pid")
for ((i=0; i<${{#tree[@]}}; i++)); do
    for file in /proc/${{tree[i]}}/task/*/children; do
        [[ -r $file ]] || continue
        for child in $(<"$file"); do
            if kill -STOP "$child" 2>/dev/null; then tree+=("$child"); fi
        done
    done
done
kill -KILL -- "${{tree[@]}}" 2>/dev/null
for attempt in {{1..50}}; do
    live=0
    for target in "${{tree[@]}}"; do
        [[ -r /proc/$target/stat ]] || continue
        line=$(<"/proc/$target/stat") || continue
        case "${{line##*) }}" in Z*|X*) ;; *) live=1 ;; esac
    done
    if ((live == 0)); then exit 0; fi
    sleep 0.05
done
exit 1
"""
    return launch, cancel


def _connector_class(collections=None):
    """Orbit's Harness as a Harbor agent; defined lazily so this file parses without Harbor."""
    import shlex
    import tempfile

    from harbor.agents.base import BaseAgent
    from harbor.agents.installed.base import NonZeroAgentExitCodeError

    class OrbitHarness(BaseAgent):
        def __init__(self, logs_dir, argv=None, sentinel=None, **kwargs):
            super().__init__(logs_dir=logs_dir, **kwargs)
            self._argv = list(argv or [])
            self._sentinel = sentinel
            self._handoff = json.loads(Path(os.environ["ORBIT_AGENT_HANDOFF"]).read_text())

        @staticmethod
        def name() -> str:
            return CONNECTOR

        def version(self) -> str | None:
            return self._handoff.get("version")

        async def _mkdir(self, environment, path: str) -> None:
            await environment.exec(f"mkdir -p {shlex.quote(path)}", user="root")

        async def setup(self, environment) -> None:
            h = self._handoff
            for mount in h["mounts"]:
                source = Path(mount["source"])
                if source.is_dir():
                    await self._mkdir(environment, mount["target"])
                    await environment.upload_dir(source, mount["target"])
                else:
                    await self._mkdir(environment, str(Path(mount["target"]).parent))
                    await environment.upload_file(source, mount["target"])
            await self._mkdir(environment, h["home"])
            await environment.upload_dir(h["agentDir"], h["home"])
            user = getattr(environment, "default_user", None)
            if user not in (None, "root", 0):
                # The task runs its agent as another account, which must own its home.
                await environment.exec(f"chown -R {shlex.quote(str(user))} {shlex.quote(h['home'])}", user="root")

        def _env_script(self) -> str:
            h = self._handoff
            env = dict(h["env"])
            if h.get("envFile"):
                for line in Path(h["envFile"]).read_text().splitlines():
                    key, sep, value = line.partition("=")
                    if sep:
                        env[key] = value
            lines = [f"export {k}={shlex.quote(v)}" for k, v in env.items() if k != "PATH"]
            if env.get("PATH"):
                path = ":".join([*h["pathDirs"], env["PATH"]])
                lines.append(f"export PATH={shlex.quote(path)}")
            elif h["pathDirs"]:
                lines.append(f'export PATH={shlex.quote(":".join(h["pathDirs"]))}:"$PATH"')
            return "\n".join(lines) + "\n"

        async def run(self, instruction, environment, context) -> None:
            h = self._handoff
            argv = [a.replace(self._sentinel, instruction) if self._sentinel else a for a in self._argv]
            # Credentials go through a private file that the command removes before the Agent starts:
            # never through the docker command line on the host, never into the Agent home.
            remote = f"/tmp/.orbit-agent-env-{os.urandom(8).hex()}"
            with tempfile.TemporaryDirectory() as tmp:
                local = Path(tmp) / "env"
                local.write_text(self._env_script())
                local.chmod(0o600)
                await environment.upload_file(local, remote)
            command = f". {remote}; command -p rm -f {remote}; exec {shlex.join(argv)}"
            launch, cancel = _agent_commands(command, remote)
            try:
                result = await environment.exec(launch)
            except asyncio.CancelledError:
                # Dispatch immediately. The Docker round trip has its own limit after Harbor cancels.
                try:
                    stopped = await environment.exec(cancel, timeout_sec=120, user="root")
                except Exception as exc:
                    # A bare TimeoutError here would be classified as a gradable Agent timeout.
                    raise OrbitCancellationError("Agent cancellation failed before grading") from exc
                if stopped.return_code != 0:
                    raise OrbitCancellationError("Could not confirm Agent cancellation before grading") from None
                raise
            finally:
                started = time.time_ns() // 1_000_000
                copied = False
                try:
                    await environment.download_dir(h["home"], h["agentDir"])
                    copied = True
                except Exception as e:  # The score never depends on it; Orbit reports missing sessions.
                    self.logger.warning(f"could not copy the Agent home back: {e}")
                finally:
                    if collections is not None:
                        collections.append({"startMs": started, "endMs": time.time_ns() // 1_000_000,
                                            "copied": copied})
            log = Path(self.logs_dir) / "orbit-agent.txt"
            output = (result.stdout or "") + (result.stderr or "")
            log.write_text(output)
            # A failed shell exec never ran the Harness. Harbor grades ordinary nonzero Agent exits.
            last = output.rstrip().rsplit("\n", 1)[-1]
            if result.return_code in (126, 127) and f"exec: {argv[0]}:" in last:
                raise RuntimeError("Orbit could not start the Harness executable")
            if result.return_code != 0:
                raise NonZeroAgentExitCodeError(f"the Agent exited with code {result.return_code}")

    return OrbitHarness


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


def _recorder_overlay(request: dict) -> list[Path]:
    """Only the recorded service can write the event file. Its host directory stays private."""
    recorder = request.get("recorder")
    if not recorder:
        return []
    name = recorder["service"]
    directory = Path(os.environ["ORBIT_OUTPUT"]) / "services" / name
    directory.mkdir(parents=True, exist_ok=True)
    log = directory / "log"
    log.touch(mode=0o600, exist_ok=False)
    binds = [
        {"type": "bind", "source": recorder["source"], "target": recorder["target"], "read_only": True},
        {"type": "bind", "source": str(log), "target": "/orbit-events"},
    ]
    overlay = Path(sys.argv[1]).with_name("recorder.compose.json")
    overlay.write_text(json.dumps({"services": {name: {"volumes": binds}}}))
    return [overlay]


UV_ARCHIVE_SHA256 = "2cf10babba653310606f8b49876cfb679928669e7ddaa1fb41fb00ce73e64f66"


def _verified_uv(path: Path) -> bytes:
    import hashlib
    import stat

    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("Expected a regular verifier uv archive")
        content = f.read(32 * 1024 * 1024)
    if hashlib.sha256(content).hexdigest() != UV_ARCHIVE_SHA256:
        raise ValueError("Expected the uv 0.9.5 x86_64 Linux GNU release archive")
    return content


def _add_verifier_cache(trial, archive: Path) -> None:
    import tempfile
    from harbor.trial.hooks import TrialEvent

    # The Solver must never see cached verifier tools. Harbor emits this event
    # after the Agent stops, before constructing the single-step shared verifier.
    async def stage(_event):
        env = trial.agent_environment
        remote = "/tmp/.orbit-verifier-" + os.urandom(16).hex()
        with tempfile.TemporaryDirectory() as tmp:
            local = Path(tmp) / "uv.tar.gz"
            local.write_bytes(_verified_uv(archive))
            await env.upload_file(local, remote + ".tar.gz")
        result = await env.exec(
            f"set -e; mkdir -m 755 {remote}; "
            f"tar -xzf {remote}.tar.gz --strip-components=1 -C {remote}; "
            f"test -x {remote}/uvx && test -x {remote}/uv || exit 1; "
            f"rm -f {remote}.tar.gz; printf '%s' \"$PATH\"",
            # Staging shares the outer runner allowance. Harbor starts its verifier timer later.
            user="root", timeout_sec=300,
        )
        if result.return_code or not result.stdout or "\n" in result.stdout:
            raise RuntimeError("Could not stage verifier uv cache")
        overrides = trial.config.verifier.env
        overrides["PATH"] = overrides.get("PATH", result.stdout) + ":" + remote

    trial.add_hook(TrialEvent.VERIFICATION_START, stage)


def _verifier_options(request: dict) -> dict:
    from urllib.parse import urlsplit

    proxy = request.get("verifierProxy")
    mirror = request.get("verifierUvMirror")
    env = {}
    if proxy:
        direct = "localhost,127.0.0.1,::1"
        if mirror:
            direct += "," + urlsplit(mirror).hostname
        env.update(http_proxy=proxy, https_proxy=proxy, HTTP_PROXY=proxy, HTTPS_PROXY=proxy,
                   no_proxy=direct, NO_PROXY=direct)
    if mirror:
        env.update(UV_INSTALLER_GITHUB_BASE_URL=mirror,
                   UV_PYTHON_INSTALL_MIRROR=mirror + "/python", UV_DEFAULT_INDEX=mirror + "/simple")
    return {"verifier": {"env": env}} if env else {}


def _check_ctrf(trial_dir: Path) -> None:
    path = trial_dir / "verifier" / "ctrf.json"
    if (path.parent.is_symlink() or path.is_symlink() or not path.is_file()
            or path.stat().st_size > 32 * 1024 * 1024):
        raise ValueError("Missing or unsafe verifier CTRF report")
    results = json.loads(path.read_bytes())["results"]
    cases = results["tests"]
    if not isinstance(cases, list) or not cases or results["summary"]["tests"] != len(cases):
        raise ValueError("Incomplete verifier CTRF report")


async def _run(request: dict, argv: list[str], collections=None) -> dict:
    from harbor.models.trial.config import (
        AgentConfig,
        EnvironmentConfig,
        TaskConfig,
        TrialConfig,
    )
    from harbor.trial.trial import Trial

    agent = request["agent"]
    if agent["name"] == CONNECTOR:
        # Harbor imports agents by path; this script is __main__.
        globals()["OrbitHarness"] = _connector_class(collections)
        selected = {
            "import_path": "__main__:OrbitHarness",
            "kwargs": {"argv": argv, "sentinel": agent["instructionSentinel"]},
        }
    else:
        selected = {"name": agent["name"]}
    config = TrialConfig(
        task=TaskConfig(path=Path(request["taskPath"])),
        trial_name=request["trialName"],
        trials_dir=_trials_dir(request),
        agent=AgentConfig(**selected, override_timeout_sec=agent.get("overrideTimeoutSec")),
        override_error_policy={
            OrbitCancellationError.__name__: {"should_grade": False, "has_valid_reward": False}
        } if agent["name"] == CONNECTOR else {},
        **_verifier_options(request),
        # Orbit removes the run's containers, networks and volumes by label once the Run ends; Harbor's
        # delete=True would also remove the images it built and rebuild them for every trial.
        environment=EnvironmentConfig(
            type="docker", delete=request.get("deleteImages", False),
            extra_docker_compose=_recorder_overlay(request),
            env=request.get("environmentEnv", {}),
        ),
    )
    trial = await Trial.create(config)
    if archive := request.get("verifierUvArchive"):
        _add_verifier_cache(trial, Path(archive))
    return _outcome(await trial.run())


def _outcome(result) -> dict:
    """The summary of a Harbor TrialResult. Multi-step trials record handled failures on their steps,
    so every recorded exception is reported (trial-level first, then steps in order) with Harbor's
    own reward validity."""
    from harbor.models.trial.error_policy import ERROR_POLICIES

    def described(exc, step=None) -> dict:
        return {
            "type": exc.exception_type,
            "message": exc.exception_message[-2000:],
            # Orbit treats exception types Harbor does not classify as untrusted.
            "known": exc.exception_type in ERROR_POLICIES,
            "policy": {
                "shouldGrade": exc.policy.should_grade,
                "hasValidReward": exc.policy.has_valid_reward,
            },
            **({"step": step} if step is not None else {}),
        }

    exceptions = [described(result.exception_info)] if result.exception_info else []
    for step in result.step_results or []:
        if step.exception_info is not None:
            exceptions.append(described(step.exception_info, step.step_name))
    rewards = result.verifier_result.rewards if result.verifier_result else None
    return {
        "verifierMode": (
            result.verifier_environment_mode.value if result.verifier_environment_mode else None
        ),
        "rewards": rewards,
        "exceptions": exceptions,
        "rewardValid": bool(result.reward_valid),
        "steps": len(result.step_results or []),
    }


def main() -> int:
    request = json.loads(Path(sys.argv[1]).read_text())
    argv = sys.argv[3:] if len(sys.argv) > 2 and sys.argv[2] == "--" else []
    trial_dir = _trials_dir(request) / request["trialName"]

    def stop(_signum, _frame):
        # Harbor records a cancellation and stops its environments on KeyboardInterrupt.
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    runtime = _runtime()
    collections = []
    try:
        expected = request.get("harborVersion")
        if expected is not None and runtime["harbor"] != expected:
            raise RuntimeError(
                f"Harbor version changed from {expected} to {runtime['harbor']}. "
                "Restore the pinned version or prepare a new registration."
            )
        outcome = asyncio.run(_run(request, argv, collections))
        if request.get("requireCtrf") and outcome.get("rewards"):
            _check_ctrf(trial_dir)
    except KeyboardInterrupt:
        _summary(request, trial_dir, runtime=runtime, state="cancelled", agentCollections=collections)
        return 130
    except Exception as e:
        _summary(
            request,
            trial_dir,
            runtime=runtime,
            state="runner_error",
            agentCollections=collections,
            error=f"{type(e).__name__}: {e}"[-2000:],
            traceback=traceback.format_exc()[-8000:],
        )
        return 1
    _summary(request, trial_dir, runtime=runtime, state="finished", agentCollections=collections, **outcome)
    return 0


if __name__ == "__main__":
    sys.exit(main())
