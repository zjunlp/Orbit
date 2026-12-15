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
<p align="center">
  <a href="https://zjunlp.github.io/Orbit/?lang=en"><strong>Project website</strong></a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="docs/catalog.md">Benchmark catalog</a> ·
  <a href="docs/README.md">Documentation</a>
</p>

**Evaluate agents on your own machines and schedule resources for recursive self-improvement (RSI).**

Orbit runs agents on selected benchmark tasks, collects the grader's results and records the
evidence behind each score. Compare reports, inspect [trajectories](docs/guides/trajectories.md)
and track CPU, memory and GPU usage from the CLI or the local Web UI.

<a id="quickstart"></a>

## Quickstart

<a id="installation"></a>

### 1. Install Orbit

Use Linux with Git and Docker available to your user without `sudo`. Choose one installer.

| Installer | Command | Runtime requirement |
| --- | --- | --- |
| npm | `npm install -g @zjunlp/orbit` | Node.js 24.18+ (24.x) |
| pip | `python -m pip install zjunlp-orbit` | Python 3.10+ |
| uv | `uv tool install zjunlp-orbit` | uv and Python 3.10+ |

All three packages include the CLI, daemon and local Web UI. The [pip and uv installers](packages/python/README.md)
supply Node automatically. Use a virtual environment for pip.

> [!NOTE]
> This README describes `main`. The published `0.2.1` release predates the official Harbor runtime,
> the RSI evaluation SDK and `orbit bench timeline`. [Build from source](#build-from-source) to use them.

<a id="usage"></a>

### 2. Calibrate a sample benchmark

This CPU tutorial needs Python 3 and the `python:3.12-slim` Docker image. It uses two built-in
controls and needs no model account or GPU. Choose a new directory and an unused benchmark name.

```bash
orbit doctor
orbit bench init demo "$HOME/orbit-demo"
```

`init` writes a small addition task and a grader. Review the generated `benchmark.json`, then run
the `&&`-joined commands printed by `init`. They check the definition, register it locally, list
task coverage and run `orbit bench calibrate demo --sample 1`.

Look for **demo: calibrated**. The empty answer should score zero and the reference answer should
receive full credit. Calibration also checks repeated runs, cleanup and rescoring for this example.

### 3. Inspect the result

Replace `JOB_ID` with the job ID printed by calibration.

```bash
orbit bench show JOB_ID
orbit bench report JOB_ID
orbit bench report JOB_ID --revision 1
orbit web --open
```

The first report records the original result. Rescoring creates a new revision. Orbit tracks
execution, cleanup and evaluation validity separately. Orbit averages valid results for each
task, then averages across tasks. When the benchmark defines its own scoring rule, the report
shows that aggregate separately.

`orbit web --open` opens the **local** dashboard. Keep the printed login URL private.
See [evaluation history](docs/guides/evaluation-history.md) and [trajectory export](docs/guides/trajectory-export.md).

<a id="benchmarks"></a>

## Benchmarks and agents

### Find a benchmark

`orbit bench catalog` lists **63 families and 65 integrations** in this checkout.
`orbit bench ls` shows registrations on your daemon. Check each [catalog entry](docs/catalog.md)
for required data, compatible tasks and validation evidence before running a suite.

| Area | Examples |
| --- | --- |
| Code and terminal tasks | HumanEval, SWE-bench, Terminal-Bench 4.0 |
| Research and model development | ASI-Bench, LongDS-Bench, ResearchClawBench, PostTrainBench |
| Tools, interaction and games | BFCL, τ²-bench, AppWorld, AgentDojo, TextArena |
| Browser, desktop and mobile | MiniWoB++, WebVoyager, Online-Mind2Web, OSWorld-V2, MobileWorld |
| Knowledge and multimodal tasks | Humanity's Last Exam (HLE), LegalBench, HealthBench, LongMemEval, MMAU |
| Embodied tasks and policies | Embodied First Exam, LIBERO, SimplerEnv, RoboTwin 2.0, RoboCasa365 |

### Run a Harbor task with Codex

Orbit schedules each attempt as one process Run. The official [Harbor](https://github.com/harbor-framework/harbor)
Trial runs the task and its verifier. Prepare a Harbor task directory and a Python environment
with Harbor on the daemon host. Replace both paths below and choose an unused registration name.

```bash
orbit bench add harbor-demo /absolute/path/to/tasks --adapter harbor -c harborPython=/opt/harbor-venv/bin/python
orbit bench coverage harbor-demo --method codex
orbit bench tasks harbor-demo --method codex
```

Replace `TASK_ID` below with a task marked supported for Codex. The filter checks task restrictions. You still need
the Codex CLI, model access and the task's dependencies. The first command below starts a separate
device login. The second submits a job that can incur model charges.

```bash
orbit auth add codex --harness codex --kind login
orbit bench run harbor-demo -t TASK_ID -m candidate=codex,auth=codex --seeds 1
```

Use `orbit bench wait JOB_ID` to wait for completion and cleanup, then inspect the report as above.
[Update old Harbor registrations](docs/guides/benchmark-resources.md#harbor-task-registrations)
before submitting new jobs. Historical reports remain readable. Harbor tasks require a new run to
obtain new scores.

<a id="add-a-benchmark"></a>

To add a benchmark, use `harbor` for Harbor tasks, `manifest` for a trusted runner that
writes result JSON, `sdk` for a Python adapter or `native` for a custom integration.
See [onboarding](docs/guides/benchmark-onboarding.md), the [adapter guide](docs/guides/bench-adapter.md)
and the [Python adapter SDK](examples/sdk/README.md).

<a id="agent-integration"></a>

### Choose an agent

`orbit agent ls` lists the 12 built-in definitions and any custom ones. Inspect installation and
authentication settings with `orbit agent show codex`. Codex and Claude Code use host CLIs.
The other built-ins specify container installation scripts. Add your own with `orbit agent add ./my-agent.json`.

| Validation scope | Built-in definitions |
| --- | --- |
| Marked `verified` in the registry | Codex (`codex`), Claude Code (`claude-code`) |
| [Recorded trial](docs/tasks/20261103-agent-registry.md), `verified` remains false | DeepSeek Harness (`dsh`) |
| Awaiting real runs | pi (`pi`), OpenCode (`opencode`), Kimi CLI (`kimi-cli`), Gemini CLI (`gemini-cli`), Qwen Code (`qwen-code`), Aider (`aider`), Goose (`goose`), GitHub Copilot CLI (`copilot-cli`), Mini-SWE-agent (`mini-swe-agent`) |

Codex and Claude Code support native session conversion to ATIF. For a host agent to **call Orbit**,
install the corresponding skills. For example, use `orbit plugin install codex`. See [plugin setup](plugin/README.md)
and [current validation limits](docs/status.md).

<a id="external-frameworks"></a>
<a id="resource-optimization-and-scheduling"></a>

## Resource scheduling and RSI

Use `orbit resources` to check availability, `orbit bench usage JOB_ID` for measured solve usage
and `orbit bench timeline JOB_ID` to see time spent queueing, starting, running and cleaning up.

Orbit accounts for [CPU and memory](docs/guides/cpu-scheduling.md) and offers exclusive GPUs or
[shared GPU reservations](docs/guides/gpu-memory-sharing.md). A reservation affects scheduling
without enforcing a GPU memory limit. Eligible standalone Runs can use [workers](docs/guides/multi-node.md).
Benchmark trials stay on the submitting node. Placement has been tested with two daemons on one host.

<details>
<summary>Run a command or a parameter sweep</summary>

From a Git checkout, submit a snapshot to a container. `-w` waits for completion.
Use the returned Run ID with `orbit logs RUN_ID` or `orbit web RUN_ID --open`.

```bash
orbit run --image python:3.12-slim --cpus 1 --mem 1 -n hello -w -- python -c 'print("hello from orbit")'
```

For a GPU sweep, use an image with your training dependencies and a host with NVIDIA drivers
and the NVIDIA Container Toolkit or CDI.

```bash
orbit sweep --image my-project:tag --gpus 1 --mem 32 -g sweep -p seed=1,2,3 -- python train.py --seed {seed}
orbit wait -g sweep
```

</details>

### Evaluate candidates from an RSI framework

HarnessGrad and FlashRSI select candidates, data splits, tasks and repetitions. The benchmark
defines grading and aggregation. Orbit schedules a Bench job, runs the candidate and independent
verifier, then returns the report and artifacts after cleanup. The framework chooses the next candidate.

Install the evaluation SDK from a [source build](#build-from-source) in the framework's **Python 3.11+**
environment. The framework also needs its evaluation hook.

```bash
python -m pip install "$(orbit sdk-path)"
```

Use a calibrated adapter that declares `external` and `candidateProtocol: orbit.candidate/1`.
Candidate execution requires same-host Docker with dependencies prepared in advance.
FlashRSI currently accepts one public text question and one trial per task, with a higher-is-better
metric aggregated by the mean. See [framework configuration and examples](docs/guides/rsi-evaluation.md).

<a id="build-from-source"></a>

## Build from source

From a checkout of `main`, use the versions in [.node-version](.node-version) and
[package.json](package.json). When switching installations, let active work finish and
stop the old daemon with `orbit daemon --stop` first.

```bash
pnpm install --frozen-lockfile
pnpm pack:release
orbit_version=$(node -p 'require("./packages/orbit/package.json").version')
npm install -g "./dist/zjunlp-orbit-${orbit_version}.tgz"
orbit doctor
orbit sdk-path
```

`orbit sdk-path` prints the bundled SDK directory. For development, install the test dependencies in
a Python 3.11 virtual environment with `python3 -m pip install -r examples/sdk/requirements-ci.txt`,
then run `pnpm verify`.

<a id="documentation"></a>

## Project links

[Design](docs/design.md) · [Status](docs/status.md) · [Contributing](AGENTS.md) ·
[Issues](https://github.com/zjunlp/Orbit/issues) · [MIT license](LICENSE) © 2026 ZJUNLP · [Third-party notices](THIRD_PARTY_NOTICES.md)
