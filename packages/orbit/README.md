<p align="center">
  <img src="https://raw.githubusercontent.com/zjunlp/Orbit/main/assets/orbit-logo.png" alt="Orbit" width="480">
</p>

# Orbit

[Project website](https://zjunlp.github.io/Orbit/?lang=en) · [Quickstart](https://github.com/zjunlp/Orbit#quickstart)

**Evaluate agents on your own machines and schedule resources for recursive self-improvement (RSI).**

Orbit runs selected benchmark tasks, records the evidence behind each score and schedules CPU,
memory and GPU resources. Compare reports and inspect trajectories in the CLI or local Web UI.

Use Linux, Node.js 24.18+ (24.x), Git and Docker usable without sudo. GPU runs also need NVIDIA
drivers and the NVIDIA Container Toolkit or CDI. No source checkout is needed.

The default home is `~/.orbit`.
v0.3.0 stores large files there too. New installations from the current source use `~/.orbit/data`.
To use a separate disk, set `ORBIT_DATA` to a dedicated absolute path in the shell that
starts Orbit, or [save the directory before first launch](https://zjunlp.github.io/Orbit/guide/?lang=en#install-data).
Keep the original path for existing histories. Changing the setting does not move files.

To review paths before first launch, run `npx -y @zjunlp/orbit config`.

Open the local Web UI. Orbit starts the daemon automatically.

```bash
npx -y @zjunlp/orbit web --open
```

If no browser opens, use the printed login URL on the Orbit host. Keep it private.
For [SSH access](https://zjunlp.github.io/Orbit/guide/?lang=en#workspace-open), forward the
port in that URL. If startup fails, run `npx -y @zjunlp/orbit doctor` to check the environment.

For a permanent installation, run `npm install -g @zjunlp/orbit`. Use `orbit config data`
to print the data path. Builds from this checkout also support `orbit config --json`.
Before [upgrading](https://zjunlp.github.io/Orbit/guide/?lang=en#install-upgrade) or
[uninstalling](https://zjunlp.github.io/Orbit/guide/?lang=en#install-uninstall), wait for jobs
and cleanup to finish, then stop the daemon with `orbit daemon --stop`.

Python users can install from PyPI with `python -m pip install zjunlp-orbit` or
`uv tool install zjunlp-orbit`. Both supply Node automatically and require Python 3.10+.
Use a virtual environment for pip. See the
[Python installation guide](https://github.com/zjunlp/Orbit/blob/main/packages/python/README.md).

To let a host agent call Orbit, run the installation command for that agent.

```bash
npx -y @zjunlp/orbit plugin install claude
npx -y @zjunlp/orbit plugin install codex
npx -y @zjunlp/orbit plugin install dsh --profile headless
npx -y @zjunlp/orbit plugin install pi
```

Restart the agent to load `orbit` and `orbit-bench`. The skills use `npx` when no global `orbit`
command is available. dsh needs pnpm and a profile with its skills service. pi means pi coding
agent. [Plugin guide](https://github.com/zjunlp/Orbit/blob/main/plugin/README.md) covers versions,
updates and removal.

The agent registry includes **12 built-in CLI definitions**: Codex, Claude Code, DeepSeek Harness
(`dsh`), pi, OpenCode, Kimi CLI, Gemini CLI, Qwen Code, Aider, Goose, GitHub Copilot CLI and
Mini-SWE-agent. Use `orbit agent ls` to inspect them, or `orbit agent add ./my-agent.json` to register
your own. The registry marks Codex and Claude Code as verified. dsh has a recorded trial and the
other nine definitions await real runs. Native session conversion to ATIF supports Codex and Claude Code.
See the [full support table](https://github.com/zjunlp/Orbit#agent-integration) for scope and setup.

With the CLI installed, try a CPU benchmark using Python 3 and the `python:3.12-slim` Docker image.
Use a new directory and an unused name. Run this block once to create, register and calibrate
the sample benchmark with empty and reference answers. Registration checks the generated
definition. You can skip the separate `--check` preview for this unmodified example.

```bash
demo_home=$(cd "$HOME" && pwd -P) &&
orbit bench init demo "$demo_home/orbit-demo" &&
orbit bench add-file "$HOME/orbit-demo/benchmark.json" --create-only &&
orbit bench coverage demo &&
orbit bench calibrate demo --sample 1
```

Orbit 0.3 includes the official Harbor runtime integration, native benchmark adapters and
revision-based [evidence queries](https://github.com/zjunlp/Orbit/blob/main/docs/guides/evidence.md).
If you registered Harbor tasks on 0.2, [update those registrations](https://github.com/zjunlp/Orbit/blob/main/docs/guides/benchmark-resources.md#harbor-task-registrations)
before starting new evaluations.

Install the bundled [evaluation SDK](https://github.com/zjunlp/Orbit/blob/main/docs/guides/rsi-evaluation.md)
in a Python 3.11+ environment after installing the CLI.

```bash
python -m pip install "$(orbit sdk-path)"
```

For offline installs, put wheels for the build requirements in `[build-system].requires`
of `$(orbit sdk-path)/pyproject.toml` and their dependencies in `WHEELHOUSE`.

```bash
python -m pip install --no-index --find-links "$WHEELHOUSE" "$(orbit sdk-path)"
```

If pip cannot write build metadata, copy the SDK directory printed by `orbit sdk-path`
to a writable location and install from that copy.

Call the SDK directly or use the [HarnessGrad and FlashRSI plugins](https://github.com/zjunlp/Orbit/tree/main/integrations/rsi)
with compatible framework hooks. Your framework chooses what to change. Orbit runs the evaluation,
publishes a report and lets you recover the same measurement after an interruption.

[Usage and configuration](https://github.com/zjunlp/Orbit#readme) ·
[Chinese guide](https://github.com/zjunlp/Orbit/blob/main/README.zh-CN.md) ·
[Validation limits](https://github.com/zjunlp/Orbit/blob/main/docs/status.md)

Orbit's original source code is licensed under MIT © ZJUNLP. Bundled dependencies retain their own
licenses. Full notices ship in `dist/web/THIRD_PARTY_LICENSES.md`. See
[Third-party notices](https://github.com/zjunlp/Orbit/blob/main/THIRD_PARTY_NOTICES.md) for license scope.
