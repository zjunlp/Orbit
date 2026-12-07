<p align="center">
  <img src="assets/orbit-logo.png" alt="Orbit" width="480">
</p>

<h1 align="center">Orbit</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@zjunlp/orbit"><img src="https://img.shields.io/npm/v/%40zjunlp%2Forbit" alt="npm version"></a>
  <a href="https://pypi.org/project/zjunlp-orbit/"><img src="https://img.shields.io/pypi/v/zjunlp-orbit" alt="PyPI version"></a>
  <a href="LICENSE"><img src="docs/assets/license-mit.svg" alt="License: MIT"></a>
  <a href="docs/status.md"><img src="docs/assets/status-development.svg" alt="Status: Early development"></a>
</p>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

**Evaluate agents across benchmarks. Schedule resources for RSI.**

Orbit connects benchmark datasets and agent CLIs, runs evaluations, and schedules CPU, memory and
GPUs for experiments and recursive self-improvement (RSI). Review scores, logs, metrics and
trajectories in the CLI or local Web UI; your RSI framework controls its improvement loop.

<a id="quickstart"></a>

## QuickStart

<a id="installation"></a>

### 1. Install

Requires **Linux, Git and Docker usable without sudo**. Choose an installer:

| Installer | Command | Runtime requirement |
| --- | --- | --- |
| npm | `npm install -g @zjunlp/orbit` | Node.js 24.18+ (24.x) |
| pip | `python -m pip install zjunlp-orbit` | Python 3.10+ |
| uv | `uv tool install zjunlp-orbit` | uv and Python 3.10+ |

All three install the same `orbit` CLI, daemon, Web UI and agent skills; **no repository clone is needed**.
pip/uv install from [PyPI](https://pypi.org/project/zjunlp-orbit/) and supply Node automatically.
Use a virtual environment for pip. GPU tasks also need NVIDIA drivers and the NVIDIA Container Toolkit or CDI.

```bash
orbit doctor
```

<a id="usage"></a>

### 2. Run a task

Run a CPU task from your project's Git repository:

```bash
cd ~/my-project
orbit run --image python:3.12-slim --cpus 1 --mem 1 -n hello -w -- python -c 'print("hello from orbit")'
orbit web --open
```

The daemon starts automatically; Orbit runs a code snapshot in `/workspace` and records the result.
Use the returned ID in `orbit logs RUN_ID --follow`. Write artifacts to `$ORBIT_OUTPUT` and JSONL metrics to `$ORBIT_METRICS`.

<details>
<summary>GPU tasks and parameter sweeps</summary>

Use an image containing your project's dependencies:

```bash
orbit run --image my-project:tag --gpus 1 --mem 32 -- python train.py
orbit sweep --image my-project:tag --gpus 1 --mem 32 -g sweep -p seed=1,2,3 -- python train.py --seed {seed}
orbit wait -g sweep
```

</details>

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

<a id="add-a-benchmark"></a>

> [!TIP]
> **Adding your own benchmark?** Register Harbor tasks directly, use `manifest` for an existing
> runner and result JSON, or generate an external adapter with `orbit bench init my-bench /absolute/path/my-bench`.
> Reuse native scoring, set task resources, then **check → register → calibrate** on real tasks.
> No Orbit rebuild is needed. Follow the [adapter guide](docs/guides/bench-adapter.md) or [Python SDK](examples/sdk/README.md).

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

<a id="external-frameworks"></a>
<a id="resource-optimization-and-scheduling"></a>

## RSI execution and resource scheduling

Orbit schedules CPU, memory and GPUs with exclusive or memory-reserved GPU sharing, queues and
worker placement, accounting for external resource use. Your RSI framework owns candidate edits and scoring.
Use `orbit resources` for availability and `orbit bench usage JOB_ID` for measured usage.
GPU sharing is reservation accounting, not hard isolation.

[GPU scheduling](docs/guides/gpu-memory-sharing.md) · [CPU scheduling](docs/guides/cpu-scheduling.md) ·
[Multiple nodes](docs/guides/multi-node.md)

### Connect an RSI framework

Orbit owns **benchmark execution and evaluation**. The RSI framework chooses the candidate Agent,
train/dev/test partitions, selected tasks and repetitions. The benchmark defines grading and its
aggregation rule. Orbit prepares task environments, runs the candidate, invokes the benchmark grader,
and returns the report, logs and artifacts after cleanup. The framework uses that feedback to evolve
the next candidate.

Install the evaluation SDK from a build containing the new interface:

```bash
python -m pip install "$(orbit sdk-path)"
```

| Framework | Integration boundary | Enable Orbit |
| --- | --- | --- |
| HarnessGrad | H0, each candidate evaluation and eval side | `--evaluation-provider orbit_evals.adapters.harnessgrad:create_provider --evaluation-config /path/to/provider.json` |
| FlashRSI | Candidate evaluation from the RSI algorithm and frozen evaluation | `evaluation.factory: orbit_evals.adapters.flashrsi:create_evaluator` |

Both integrations need the corresponding framework evaluation hook. They keep RSI methods unchanged.
A benchmark is registered once in Orbit and must declare `candidateProtocol: orbit.candidate/1`.
The same benchmark adapter then executes compatible candidates from either framework; the framework
plugin never calls its native benchmark setup or grader.

The shared `EvaluationClient` submits existing Bench jobs through `orbit bench submit`, retains
recoverable tickets, waits for resource cleanup and retrieves benchmark reports and artifacts.
See the [interface, framework configurations and controls](docs/guides/rsi-evaluation.md).
Current candidate execution is Docker on the same host; runtime dependencies must be prepared
explicitly. FlashRSI's initial plugin supports text tasks, not interactive benchmark environments.
The earlier `orbit_tasks`, native trial/rollout delegation and HarnessGrad-specific commands are
removed. Historical Runs and evaluation artifacts remain readable.

<a id="documentation"></a>

## More

[Docs](docs/README.md) · [Design](docs/design.md) · [Status](docs/status.md) · [Contributing](AGENTS.md) ·
[Issues](https://github.com/zjunlp/Orbit/issues). Develop with `pnpm install --frozen-lockfile`; validate with `pnpm verify`.

Orbit's `harbor` adapter independently implements the [Harbor](https://github.com/harbor-framework/harbor) task format.
Source: [MIT](LICENSE) © 2026 ZJUNLP. Dependency and presentation licenses:
[third-party notices](THIRD_PARTY_NOTICES.md) and [presentation notes](docs/ppt/README.md#来源与许可).
