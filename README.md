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
  <a href="https://zjunlp.github.io/Orbit/guide/?lang=en">User guide</a> ·
  <a href="docs/catalog.md">Benchmark catalog</a> ·
  <a href="#external-frameworks">RSI &amp; Python SDK</a> ·
  <a href="docs/README.md">Reference</a>
</p>

**Evaluate agents on your own machines and trace each score back to the run that produced it.**

Choose an agent and a benchmark. Orbit checks that they work together, schedules CPU, memory and GPUs,
and runs the tasks through official Harbor Trials or a native runner. Each report links scores to
the attempts and evidence behind them.

![An agent and a benchmark enter Orbit's evaluation engine. Orbit schedules runs and returns a versioned report and evidence. RSI frameworks use the feedback to refine the agent.](docs/assets/orbit-overview.svg)

Use the CLI or Web UI to compare agents on the same tasks. For recursive self-improvement (RSI),
your framework can use the [Python SDK](#external-frameworks) to collect feedback, update the agent
and submit the next evaluation.

[Architecture](docs/architecture.md) · [Evaluation engine](docs/evaluation-engine.md) · [Resource scheduling](#resource-optimization-and-scheduling)

<a id="quickstart"></a>

## Quickstart

<a id="installation"></a>

### 1. Install Orbit

Use Linux with Git and Docker available to your user without `sudo`. Choose one installer.

> [!NOTE]
> **Upgrading from 0.2.x?** Let active jobs finish and run `orbit daemon --stop` before upgrading.
> [Migrate existing Harbor registrations](docs/guides/benchmark-resources.md#harbor-task-registrations)
> before submitting new tasks. Historical reports remain readable.

| Installer | Command | Runtime requirement |
| --- | --- | --- |
| npm | `npm install -g @zjunlp/orbit` | Node.js 24.18+ (24.x) |
| pip | `python -m pip install zjunlp-orbit` | Python 3.10+ |
| uv | `uv tool install zjunlp-orbit` | uv and Python 3.10+ |

Both npm and PyPI packages include the CLI, daemon, local Web UI and Python SDK source. The [pip and uv installers](packages/python/README.md)
supply Node automatically. Use a virtual environment for pip.

Run `orbit config` to check **where Orbit stores local data** before you start. By default Orbit keeps its
database, settings and credentials in `~/.orbit`. Fresh builds from this checkout use `~/.orbit/data`
for runs and large files. Existing installations keep their original paths.
To use a separate disk, see [local storage and backups](docs/guides/local-data.md) before running `orbit doctor`.

<a id="usage"></a>

### 2. Calibrate a sample benchmark

This [CPU example](https://zjunlp.github.io/Orbit/?lang=en#report) needs Python 3 and the
`python:3.12-slim` Docker image. It uses two built-in controls and needs no model account or GPU.

```bash
orbit doctor
```

On a CPU-only machine, you can continue if the only `FAIL` on v0.3.0 is a missing `nvidia-smi`.
Resolve any other failures first. Choose an unused name and a new directory outside Orbit’s data paths.

```bash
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
orbit evidence query JOB_ID --report 1 --outcome fail --include verification --json
orbit web --open
```

In this example, revision 1 contains the original scores and revision 2 records the rescore.
The [evidence query](docs/guides/evidence.md) selects two `empty` trials from revision 1.
Each scored a valid zero. The `fail` filter selects valid results below full credit and excludes
invalid evaluations. Each row identifies the solve and verification Runs.

Orbit averages valid results per task and then across tasks. The report also shows the benchmark's
own aggregate when the benchmark defines one.

`orbit web --open` opens the **local** dashboard. Keep the printed login URL private.
See [evaluation history](docs/guides/evaluation-history.md) and [trajectory export](docs/guides/trajectory-export.md).

<a id="benchmarks"></a>

## Benchmarks and agents

### Find a benchmark

`orbit bench catalog` lists **64 families and 66 integrations** in this checkout.
`orbit bench ls` shows registrations on your daemon. Check each [catalog entry](docs/catalog.md)
for required data, compatible tasks and validation evidence before running a suite.

| Area | Examples |
| --- | --- |
| Code and terminal tasks | HumanEval, SWE-bench, Terminal-Bench 2.1 and 4.1.1 |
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

Choose a supported `TASK_ID` and prepare the Codex CLI, model access and task dependencies.
Run `orbit auth list` first. If you already have a suitable profile, skip the login and use its name
in `auth=`. Otherwise choose an unused profile name. `auth add` replaces a profile of the same name.

```bash
orbit auth add codex --harness codex --kind login
```

After login, the following command submits one job and can incur model charges.

```bash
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

<a id="resource-scheduling-and-rsi"></a>
<a id="resource-optimization-and-scheduling"></a>

## Resource scheduling

Use `orbit resources` to check availability, `orbit bench usage JOB_ID` for measured solve usage
and `orbit bench timeline JOB_ID` to see time spent queueing, starting, running and cleaning up.

Orbit accounts for [CPU and memory](docs/guides/cpu-scheduling.md) and offers exclusive GPUs or
[shared GPU reservations](docs/guides/gpu-memory-sharing.md). A reservation affects scheduling
without enforcing a GPU memory limit.

### Add a server over SSH

SSH registration and manual placement were added after v0.3.0. If `orbit node add --help`
expects a URL, [build from source](#build-from-source) before following these steps.

Use an SSH alias available to the user running the local Orbit daemon. Verify the host key and
non-interactive login first. Replace `gpu-lab` with your alias.

```bash
orbit node add gpu-lab
orbit node ls
orbit resources
```

Orbit checks the Linux host and tries to prepare a worker over an SSH tunnel. A compatible worker
can receive queued work automatically. To monitor resources without setting up execution, use
`orbit node add gpu-lab --observe-only` instead. Both options are available under
**Resources → Add SSH server**.

For manual placement, submit with `orbit run --manual` or `orbit sweep --manual`. In **Resources**,
drag a queued Run to a server or GPU, review the preview and select **Confirm assignment**.
You can also preview with `orbit place RUN_ID --node gpu-lab --check` and repeat without `--check`
to confirm. Only undispatched Runs can be reassigned.

Eligible standalone Docker Runs and some benchmark solve Runs can execute remotely.
Orbit brings portable solve outputs back to the submitting node for verification and scoring.
See the [multi-node guide](docs/guides/multi-node.md) for runtime caching, SSH prerequisites,
placement limits, recovery and migration from URL-based workers.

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

<a id="external-frameworks"></a>
<a id="evaluate-candidates-from-an-rsi-framework"></a>

## RSI and the Python SDK

An RSI framework can call the evaluation SDK directly. The framework chooses candidates, splits and
repetitions. The benchmark defines grading and aggregation. Orbit returns the report and its
evidence after cleanup. You can also save a candidate from one framework and reuse it as another
framework's starting harness.

Once `orbit` is on your PATH, install the bundled SDK in your framework's **Python 3.11+** environment.

```bash
python -m pip install "$(orbit sdk-path)"
```

Use the calibration `JOB_ID` from the quickstart to read the original scores without running any new tasks.

```python
from orbit_evals import EvaluationClient

with EvaluationClient(work_root=".") as client:
    result = client.result("JOB_ID", report_revision=1, prefetch=())
    for row in result.scores:
        print(row["method"], row["task"], row["seed"], row["value"], row["evaluation"])
```

For a new evaluation, use `client.evaluate(body, checkpoint=path)`. Give each measurement its own
directory. After an interruption, `client.resume(path)` reconnects to the original request.
Reads through that checkpoint stay on the same report revision. For agents that record trajectories,
use `result.trajectories(outcome="fail")` to inspect attempts that fell short of full credit.

The bundled [reference plugins](integrations/rsi/README.md) require a compatible evaluation hook in the framework.

| Framework | How to use it |
| --- | --- |
| [HarnessGrad](integrations/rsi/orbit_rsi/harnessgrad/README.md) | Read scores and traces for each repetition. Reopen a retained round to recover its measurement. |
| [FlashRSI](integrations/rsi/orbit_rsi/flashrsi/README.md) | Use public text tasks and a higher-is-better mean metric. Repeat tasks in separate calls. Supply a stable `call_id` for replay. |

Choose a registered CLI, a CLI with an editable instruction bundle, or a source candidate.
**Source candidates** need a benchmark that supports `external` and `orbit.candidate/1`, plus
same-host Docker with dependencies prepared. See the [SDK and integration guide](docs/guides/rsi-evaluation.md)
for submission, feedback and portable harnesses.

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

[Build from source](#build-from-source) · [Design](docs/design.md) · [Status](docs/status.md) · [Contributing](AGENTS.md) ·
[Issues](https://github.com/zjunlp/Orbit/issues) · [MIT license](LICENSE) © 2026 ZJUNLP · [Third-party notices](THIRD_PARTY_NOTICES.md)
