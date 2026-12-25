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

```bash
npx -y @zjunlp/orbit config
npx -y @zjunlp/orbit doctor
```

Install the CLI permanently with `npm install -g @zjunlp/orbit`, then use `orbit` instead of
`npx -y @zjunlp/orbit`. The daemon starts automatically on the first command that needs it.

`orbit config` shows storage paths without starting the daemon. Add `--json` for scripts.
New installations keep state in `~/.orbit` and large files in `~/.orbit/data`.
To use a separate disk, run `orbit config data /absolute/path/to/orbit-data` before your
first evaluation. Changing this setting does not move files. Run `orbit daemon --stop`
after changing the path or before upgrading. The next command that needs the daemon
restarts it. See [local data and upgrades](https://github.com/zjunlp/Orbit/blob/main/docs/guides/local-data.md).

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
Use a new directory and an unused name. Review the generated definition and follow the printed commands
to register and calibrate it. The tutorial uses empty and reference answers.

```bash
orbit bench init demo "$HOME/orbit-demo"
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

Call the SDK directly or use the [HarnessGrad and FlashRSI plugins](https://github.com/zjunlp/Orbit/tree/main/integrations/rsi)
with compatible framework hooks. Your framework chooses what to change. Orbit runs the evaluation,
publishes a report and lets you recover the same measurement after an interruption.

[Usage and configuration](https://github.com/zjunlp/Orbit#readme) ·
[Chinese guide](https://github.com/zjunlp/Orbit/blob/main/README.zh-CN.md) ·
[Validation limits](https://github.com/zjunlp/Orbit/blob/main/docs/status.md)

Orbit's original source code is licensed under MIT © ZJUNLP. Bundled dependencies retain their own
licenses. Full notices ship in `dist/web/THIRD_PARTY_LICENSES.md`. See
[Third-party notices](https://github.com/zjunlp/Orbit/blob/main/THIRD_PARTY_NOTICES.md) for license scope.
