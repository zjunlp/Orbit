<p align="center">
  <img src="assets/orbit-logo.png" alt="Orbit" width="480">
</p>

<h1 align="center">Orbit</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@zjunlp/orbit"><img src="https://img.shields.io/npm/v/%40zjunlp%2Forbit" alt="npm version"></a>
  <a href="LICENSE"><img src="docs/assets/license-mit.svg" alt="License: MIT"></a>
  <a href="docs/status.md"><img src="docs/assets/status-development.svg" alt="Status: Early development"></a>
</p>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

**Orbit provides unified execution, resource scheduling and traceable results for agent experiments
and evaluations, with support for external RSI frameworks.**

You choose the work; Orbit schedules it and keeps code snapshots, logs, metrics and artifacts.
Review results through the CLI, HTTP API or local Web UI. External frameworks own their
candidate edits and RSI loops.

<a id="quickstart"></a>
<a id="installation"></a>

## Install

Requires **Linux, Git and Docker usable without sudo**. Choose an installer:

| Installer | Command | Runtime requirement |
| --- | --- | --- |
| npm | `npm install -g @zjunlp/orbit` | Node.js 24.18+ (24.x) |
| pip | `python -m pip install zjunlp-orbit` | Python 3.10+ |
| uv | `uv tool install zjunlp-orbit` | uv and Python 3.10+ |

The first PyPI release is pending; the pip/uv commands above become available after publication.
For now, [build and install a local wheel](packages/python/README.md#build-from-this-repository).
Python installs supply the Node runtime. Use a virtual environment for pip.

```bash
orbit doctor
```

The package includes the CLI, daemon, Web UI and agent skills. The daemon starts automatically.
GPU tasks also need NVIDIA drivers and the NVIDIA Container Toolkit or CDI.

<a id="usage"></a>

## Run tasks with Orbit

Run a CPU task from your project's Git repository:

```bash
cd ~/my-project
orbit resources
orbit run --image python:3.12-slim --cpus 1 --mem 1 -n hello -w -- python -c 'print("hello from orbit")'
orbit ps -a
orbit logs RUN_ID --follow
orbit web --open
```

Replace `RUN_ID` with the submitted ID. Orbit options precede `--`; the task command follows it.
The code snapshot runs in `/workspace` by default. Write artifacts to `$ORBIT_OUTPUT` and JSONL
metrics to `$ORBIT_METRICS`. Use `orbit artifacts RUN_ID` to list outputs and `orbit cancel RUN_ID` to cancel.

For GPU tasks or parameter sweeps, replace `my-project:tag` with an image containing your dependencies:

```bash
orbit run --image my-project:tag --gpus 1 --mem 32 -- python train.py
orbit sweep --image my-project:tag --gpus 1 --mem 32 -g sweep -p seed=1,2,3 -- python train.py --seed {seed}
orbit wait -g sweep
```

<a id="external-frameworks"></a>

## Use external RSI frameworks

### HarnessGrad

Prepare a HarnessGrad checkout, Python environment and experiment config on the daemon's host,
then submit the whole experiment:

```bash
orbit harnessgrad --project /srv/HarnessGrad --python /srv/hg-venv/bin/python \
  --cpus 4 --mem 8 --timeout 120 --pass-env OPENAI_API_KEY --json \
  -- --config experiments/my-study.json
orbit wait RUN_ID --json
orbit harnessgrad-result RUN_ID --json
```

Replace the paths and config with your own; credentials come from the daemon's environment.
HarnessGrad retains its native loop, sandboxing and scoring; Orbit handles execution, resources and records.
To schedule each task separately, pass `trial_executor=OrbitTrialExecutor(...)` to the native `evaluate(...)`.
See [whole experiments](docs/guides/harnessgrad.md) and the [per-task integration](docs/guides/harnessgrad-tasks.md).

### FlashRSI

A FlashRSI-specific adapter is not implemented yet. Its task execution can be connected to Orbit's
CLI/HTTP API to submit tasks, wait and retrieve results. This generic flow requires caller-side integration:

```bash
orbit run --image my-task:tag --cpus 2 --mem 4 --json -- python task.py
orbit wait RUN_ID --json
orbit artifact RUN_ID result.json
```

Run from the task's Git repository, replace the image and `task.py` with your task entrypoint, and
write results to `$ORBIT_OUTPUT/result.json`. The caller keeps its scoring and result interpretation.
For HTTP submission and recovery, see the [Run API](docs/design.md#4-核心契约r1-目标字段以-contracts-为准).

<a id="benchmarks"></a>

## Benchmarks and agents

### Benchmarks

The catalog contains **63 benchmark families**. Selected examples are below; see the
[full catalog](docs/catalog.md) or `orbit bench catalog` for setup and validation scope.

| Area | Examples |
| --- | --- |
| Code and terminal tasks | HumanEval, SWE-bench, Terminal-Bench 4.0 |
| Research and model development | ASI-Bench, LongDS-Bench, ResearchClawBench, PostTrainBench |
| Tools, interaction and games | BFCL, τ²-bench, AppWorld, AgentDojo, TextArena |
| Browser, desktop and mobile | MiniWoB++, WebVoyager, Online-Mind2Web, OSWorld-V2, MobileWorld |
| Knowledge and multimodal tasks | HLE, LegalBench, HealthBench, LongMemEval, MMAU |
| Embodied tasks and policies | Embodied First Exam, LIBERO, SimplerEnv, RoboTwin, RoboCasa365 |

Register a prepared Harbor task directory and run an evaluation:

```bash
orbit bench add demo /absolute/path/to/tasks --adapter harbor
orbit bench tasks demo
orbit auth add codex --harness codex --kind login
orbit bench run demo -t TASK_ID -m candidate=codex,auth=codex --seeds 1
orbit bench show JOB_ID
```

Use a listed `TASK_ID` and the returned `JOB_ID`; complete Agent login and task prerequisites first.
Each adapter documents its native tasks, scoring and checked scope. See [evaluation setup](docs/guides/benchmark-onboarding.md).

<a id="agent-integration"></a>

### Agents

| Validation scope | Built-in agent definitions |
| --- | --- |
| Recorded real runs | Codex (`codex`), Claude Code (`claude-code`), DeepSeek Harness (`dsh`) |
| Definitions provided; real runs pending | pi (`pi`), OpenCode (`opencode`), Kimi CLI (`kimi-cli`), Gemini CLI (`gemini-cli`), Qwen Code (`qwen-code`), Aider (`aider`), Goose (`goose`), GitHub Copilot CLI (`copilot-cli`), Mini-SWE-agent (`mini-swe-agent`) |

```bash
orbit agent ls
orbit agent add ./my-agent.json
```

To let a host agent call Orbit, install skills with `orbit plugin install codex`. Claude Code, dsh
and pi are also supported; see [plugin setup](plugin/README.md) and [current validation](docs/status.md).

## Add a benchmark

Register Harbor task directories directly. Use `manifest` for an existing image, native runner
and result JSON. For other formats, generate an external adapter without rebuilding Orbit:

```bash
orbit bench init my-bench /absolute/path/my-bench
```

Replace the tutorial tasks with real ones, implement `tasks / solve / verify / score`, reuse the native
grader, and set CPU, memory, GPU and timeout requirements in `resources.json`. Then check, register
and calibrate in order, continuing only after each step succeeds:

```bash
orbit bench add-file /absolute/path/my-bench/benchmark.json --check --json
orbit bench add-file /absolute/path/my-bench/benchmark.json --create-only
orbit bench coverage my-bench
orbit bench calibrate my-bench --sample 1
```

Template calibration checks the example wiring only; validate real tasks against their official scoring.
See the [adapter guide](docs/guides/bench-adapter.md) and [Python SDK](examples/sdk/README.md).

## Resource optimization and scheduling

Orbit accounts for CPU, memory and GPUs, with exclusive or memory-reserved GPU sharing,
external-use detection, queues and worker placement. Use `orbit resources` for availability and
`orbit bench usage JOB_ID` for measured usage. GPU sharing is reservation accounting, not hard isolation.

This section will expand with usage-based resource tuning and scheduling improvements. Current guides:
[GPU scheduling](docs/guides/gpu-memory-sharing.md) · [CPU scheduling](docs/guides/cpu-scheduling.md) ·
[Multiple nodes](docs/guides/multi-node.md).

<a id="documentation"></a>

## More

[Docs](docs/README.md) · [Design](docs/design.md) · [Status](docs/status.md) · [Contributing](AGENTS.md) ·
[Issues](https://github.com/zjunlp/Orbit/issues). Develop with `pnpm install --frozen-lockfile`; validate with `pnpm verify`.

Orbit's `harbor` adapter independently implements the [Harbor](https://github.com/harbor-framework/harbor) task format.
Source: [MIT](LICENSE) © 2026 ZJUNLP. Dependency and presentation licenses:
[third-party notices](THIRD_PARTY_NOTICES.md) and [presentation notes](docs/ppt/README.md#来源与许可).
