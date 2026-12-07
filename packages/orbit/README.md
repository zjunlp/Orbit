<p align="center">
  <img src="https://raw.githubusercontent.com/zjunlp/Orbit/main/assets/orbit-logo.png" alt="Orbit" width="480">
</p>

# Orbit

Orbit provides unified execution, resource scheduling and traceable results for agent experiments
and evaluations, with support for external RSI frameworks.

Submit experiments or benchmark trials through the CLI and HTTP API. Orbit schedules resources,
executes the work, and records code snapshots, logs, metrics, artifacts and ATIF trajectories for
local Web review. External frameworks own candidates, improvement loops and selection decisions.
The implemented HarnessGrad integration delegates individual native tasks to Orbit.

Requires Linux, Node.js 24.18+ (24.x), Git and Docker usable without sudo. GPU runs also need NVIDIA
drivers and the NVIDIA Container Toolkit or CDI. No source checkout is needed; pnpm is only required for dsh plugin installation.

```bash
npx -y @zjunlp/orbit doctor
```

Install the CLI permanently with `npm install -g @zjunlp/orbit`, then use `orbit` instead of
`npx -y @zjunlp/orbit`. The daemon starts automatically on the first command that needs it.

Python users can also install a release wheel with pip or `uv tool install`; that distribution supplies
its own Node runtime. PyPI publication under `zjunlp-orbit` is pending. See the
[Python installation guide](https://github.com/zjunlp/Orbit/blob/main/packages/python/README.md).

Choose the installer for your agent:

```bash
npx -y @zjunlp/orbit plugin install claude
npx -y @zjunlp/orbit plugin install codex
npx -y @zjunlp/orbit plugin install dsh --profile headless
npx -y @zjunlp/orbit plugin install pi
```

Restart the agent to load `orbit` and `orbit-bench`. The skills use `npx` when no global `orbit`
command is available. dsh needs pnpm and a profile with its skills service; pi means pi coding
agent. [Plugin guide](https://github.com/zjunlp/Orbit/blob/main/plugin/README.md) covers versions,
updates and removal.

The agent registry includes **12 built-in CLI definitions**: Codex, Claude Code, DeepSeek Harness
(`dsh`), pi, OpenCode, Kimi CLI, Gemini CLI, Qwen Code, Aider, Goose, GitHub Copilot CLI and
Mini-SWE-agent. Use `orbit agent ls` to inspect them, or `orbit agent add ./my-agent.json` to register
your own. Codex, Claude Code and dsh have recorded real runs; the other nine container definitions
still need real validation. Native session conversion to ATIF supports Codex and Claude Code.
See the [full support table](https://github.com/zjunlp/Orbit#agent-integration) for scope and setup.

```bash
npx -y @zjunlp/orbit run --image python:3.12-slim -- python -c 'print("hello")'
npx -y @zjunlp/orbit ps -a
npx -y @zjunlp/orbit web
```

[Usage and configuration](https://github.com/zjunlp/Orbit#readme) ·
[Chinese guide](https://github.com/zjunlp/Orbit/blob/main/README.zh-CN.md) ·
[Validation limits](https://github.com/zjunlp/Orbit/blob/main/docs/status.md)

Orbit's original source code: MIT © ZJUNLP. Bundled dependencies retain their own licenses;
full notices ship in `dist/web/THIRD_PARTY_LICENSES.md`. See
[Third-party notices](https://github.com/zjunlp/Orbit/blob/main/THIRD_PARTY_NOTICES.md) for license scope.
