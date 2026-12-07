<p align="center">
  <img src="assets/orbit-logo.png" alt="Orbit" width="480">
</p>

<h1 align="center">Orbit</h1>

<p align="center">Unified execution, resource scheduling and traceable results for agent experiments and evaluations.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@zjunlp/orbit"><img src="https://img.shields.io/npm/v/%40zjunlp%2Forbit" alt="npm version"></a>
  <a href="LICENSE"><img src="docs/assets/license-mit.svg" alt="License: MIT"></a>
  <a href="docs/status.md"><img src="docs/assets/status-development.svg" alt="Status: Early development"></a>
</p>

<p align="center"><a href="#quickstart">Quickstart</a> · <a href="#usage">Experiments</a> · <a href="#benchmarks">Evaluations</a> · <a href="#external-frameworks">External frameworks</a> · <a href="#documentation">Docs</a></p>
<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

**Orbit provides unified execution, resource scheduling and traceable results for agent experiments
and evaluations, with support for external RSI frameworks.**

Submit work from an agent, a script or your terminal. Orbit schedules it against available resources,
runs it, and keeps the code snapshot, execution records and results together for local review.
External frameworks own their research or recursive self-improvement (RSI) loops, candidate edits
and selection decisions.

<a id="features"></a>

## What Orbit provides

| Capability | Included |
| --- | --- |
| Execution | Docker runs, code snapshots, images, data mounts, parameter sweeps, timeouts, cancellation and bounded failure checkpoints; native runner integration where required. |
| Resource scheduling | GPU reservations or exclusive leases, CPU/RAM/device accounting, external-use detection, queues and worker placement. Leases are released after cleanup is confirmed. |
| Evaluation | Agent definitions and benchmark adapters, task/configuration/seed selection, native verification, calibration and comparison. Execution outcome, evaluation validity and cleanup are separate. |
| Traceable results | Logs, metrics, artifacts, configuration fingerprints, versioned reports and ATIF trajectories, accessible through CLI, HTTP and the local Web UI. |

Orbit is designed for a single user running work on their own machines. Benchmark-specific execution
and scoring stay in adapters. The daemon owns the shared Run lifecycle and resource ledger.

<a id="quickstart"></a>
<a id="requirements"></a>
<a id="installation"></a>

## Quickstart

Requires **Linux, Git, Docker usable without sudo, and Node.js 24.18+ (24.x)** for npm installation.
GPU runs also require NVIDIA drivers and the NVIDIA Container Toolkit or CDI. CPU runs need no GPU.

```bash
npm install -g @zjunlp/orbit
orbit doctor
```

The package includes the CLI, daemon, Web UI and agent skills. To try the CLI without a global
installation, use `npx -y @zjunlp/orbit doctor`. A Python distribution can package the same CLI with
its Node runtime; see [pip/uv installation and local wheels](packages/python/README.md).

<a id="first-use"></a>

From a Git repository, run a small CPU experiment:

```bash
cd ~/my-project
orbit resources
orbit run --image python:3.12-slim --cpus 1 --mem 1 -n hello -w -- python -c 'print("hello from orbit")'
orbit ps -a
orbit web --open
```

Orbit options precede `--`; your command follows it. By default, Orbit snapshots the repository,
including uncommitted, non-ignored files, and runs the command in `/workspace`.
The local daemon starts automatically when needed.

<a id="usage"></a>

## Run experiments

Run a command or expand a parameter grid into Runs:

```bash
orbit run --image pytorch/pytorch:latest --gpus 1 --mem 32 -n baseline -- python train.py
orbit sweep --image pytorch/pytorch:latest --gpus 1 --mem 32 -g sweep \
  -p lr=1e-4,3e-4 -p seed=1,2,3 -- python train.py --lr {lr} --seed {seed}
orbit wait -g sweep
```

Use an image containing your project's dependencies. Pin its version or digest for reproducible
experiments. The sweep submits six Runs, which wait for resources through the same queue.
Use `orbit run --check` for preflight and `orbit run --help` for mounts, networks and resource options.

| Inside a Docker run | Purpose |
| --- | --- |
| `/workspace` | Working copy of the project snapshot |
| `$ORBIT_OUTPUT` | Outputs to retain as artifacts |
| `$ORBIT_METRICS` | JSONL metrics, for example `{"step": 10, "loss": 0.3}` |
| `$ORBIT_RUN_ID` | Identity of the current Run |

```bash
orbit show RUN_ID
orbit logs RUN_ID --follow
orbit artifacts RUN_ID --json
orbit note RUN_ID "Record the conclusion and supporting artifacts."
orbit cancel RUN_ID
```

Most commands support `--json`. Optional [failure checkpoints](docs/guides/checkpoints.md) restore
supported local Docker files and sessions into a new Run; applications must save their own progress.

<a id="agent-integration"></a>

## Connect agents

Agents with shell access can call Orbit's CLI. Install a host plugin to provide the `orbit` and
`orbit-bench` skills:

```bash
orbit plugin install claude
orbit plugin install codex
orbit plugin install dsh --profile headless
orbit plugin install pi
```

Choose the command for your host and restart the agent. dsh also needs pnpm and a profile with its
skills service. See [plugin installation and scope](plugin/README.md).

For agents executed inside an evaluation, Orbit has a separate registry:

| Agent | Registry name | Host plugin | In-container validation | Native session → ATIF |
| --- | --- | --- | --- | --- |
| OpenAI Codex | `codex` | ✅ | Real runs validated | ✅ |
| Claude Code | `claude-code` | ✅ | Real runs validated | ✅ |
| DeepSeek Harness | `dsh` | ✅ | Real Harbor sample validated | Not implemented |
| pi coding agent | `pi` | ✅ | Definition provided; not run | Not implemented |
| OpenCode | `opencode` | — | Definition provided; not run | Not implemented |
| Kimi CLI | `kimi-cli` | — | Definition provided; not run | Not implemented |
| Gemini CLI | `gemini-cli` | — | Definition provided; not run | Not implemented |
| Qwen Code | `qwen-code` | — | Definition provided; not run | Not implemented |
| Aider | `aider` | — | Definition provided; not run | Not implemented |
| Goose | `goose` | — | Definition provided; not run | Not implemented |
| GitHub Copilot CLI | `copilot-cli` | — | Definition provided; not run | Not implemented |
| Mini-SWE-agent | `mini-swe-agent` | — | Definition provided; not run | Not implemented |

These are recorded development checks, not a guarantee that every Agent works with every benchmark.
The benchmark's declared capabilities determine compatible combinations. See [current validation](docs/status.md).

```bash
orbit agent ls
orbit agent show codex
orbit agent add ./my-agent.json
orbit auth add codex --harness codex --kind login
orbit auth test codex
```

Custom [agent definitions](packages/orbit/src/contracts/agent.ts) describe installation, commands,
authentication and capabilities. Auth profiles supply credentials to runs; use secret inputs or
`--pass-env`, not recorded environment values or command arguments. `auth test` makes a real model call.

<a id="benchmarks"></a>

## Evaluate agents

Find an integration and inspect its preparation instructions:

```bash
orbit bench catalog
orbit bench catalog humaneval
orbit bench resources humaneval
```

Orbit supports code, research, tool-use, GUI and embodied evaluations through adapters. Harbor task
format, manifest, Python SDK and native integrations use one adapter protocol and the same Run/resource
infrastructure. Existing simulator and policy integrations are benchmark adapters, with their own
requirements and validation scope.

For a prepared Harbor task directory:

```bash
orbit bench add demo --adapter harbor --path /absolute/path/to/tasks
orbit bench tasks demo
orbit bench run demo -t TASK_ID -m oracle -m empty --seeds 1
orbit bench run demo -t TASK_ID -m candidate=codex,auth=codex --seeds 1
orbit bench jobs
orbit bench show JOB_ID
orbit bench compare JOB_ID_1 JOB_ID_2
orbit bench usage JOB_ID
```

Replace `TASK_ID` with a supported task from `bench tasks`; configure any task-specific prerequisites
and verifier credentials first. Reference (`oracle`) and empty controls help check the integration.
The agent example uses the auth profile created above.

Each Trial binds a task, evaluation configuration and seed or sample plan. Orbit retains native
verification and records execution, score validity and cleanup independently. Infrastructure failure
is not a zero score. Reports preserve failed/missing coverage and their aggregation rules; comparisons
show the conditions used. Frozen task files, rescoring and retry consolidation retain the underlying evidence.

Start with [benchmark onboarding](docs/guides/benchmark-onboarding.md),
[adapter development](docs/guides/bench-adapter.md) or the [Python adapter SDK](examples/sdk/README.md).

<a id="external-frameworks"></a>

## Connect an external framework

Submit a Run specification through the existing CLI/HTTP API, then look up, wait for, cancel and
collect that Run through the same interfaces. For example, save this as `run.json`:

```json
{
  "image": "python:3.12-slim",
  "command": ["python", "-c", "print('hello from orbit')"],
  "resources": { "cpus": 1, "memGB": 1 }
}
```

```bash
orbit submit run.json --check --json
orbit submit run.json --json
orbit wait RUN_ID --json
orbit artifact RUN_ID path/to/result.json
```

For recoverable integration, use the Run API/client envelope with `requestId` and `spec`, and retain
the request ID for lookup after an uncertain response. The plain `orbit submit` command accepts a
RunSpec only; it does not expose that request-ID envelope. See [the Run contract](docs/design.md#4-核心契约r1-目标字段以-contracts-为准)
and [evaluation request recovery](docs/guides/evaluation-recovery.md).

The [HarnessGrad per-task executor](docs/guides/harnessgrad-tasks.md) is an implemented integration:
HarnessGrad owns candidates, rounds, native scoring and aggregation; Orbit runs each uncached task
with a resource reservation and returns its native receipt. Other frameworks can build on these
execution interfaces. The [whole-experiment HarnessGrad wrapper](docs/guides/harnessgrad.md) is also
retained. A universal RSI SDK and a FlashRSI-specific integration are not implemented.

<a id="web-ui"></a>

## Review results

`orbit web --open` opens the local Web UI for Runs, evaluations, logs, metrics, artifacts,
configuration comparisons, ATIF trajectories and resource usage. Native session conversion currently
supports Codex and Claude Code; adapters can also supply native ATIF evidence.

[Trajectory review](docs/guides/trajectories.md) and [export](docs/guides/trajectory-export.md) keep
records available for external analysis. Store personal experiment notes and artifacts outside this
source repository; `docs/` holds reusable product and development documentation.

<a id="several-machines"></a>
<a id="configuration-and-files"></a>
<a id="configuration"></a>

## Resources and storage

| Need | Entry point |
| --- | --- |
| Inspect availability, leases and queue reasons | `orbit resources` and the Web Resources page |
| Share a GPU by declared memory reservation | [GPU memory scheduling](docs/guides/gpu-memory-sharing.md) |
| Understand CPU admission | [CPU scheduling](docs/guides/cpu-scheduling.md) |
| Place work on workers | [Multi-node setup and limits](docs/guides/multi-node.md) |
| Keep large outputs on a data disk | `orbit config data /absolute/path`, or `ORBIT_DATA` |

GPU memory sharing is reservation accounting, not a hard CUDA memory or compute partition.
The daemon stores state in `~/.orbit` (`ORBIT_HOME` overrides it) and serves an authenticated HTTP
API on localhost. CLI and Web use that API. For remote browser access, use an SSH tunnel to the
port reported by `orbit web`.

<a id="roadmap"></a>

## Current scope

Orbit is in early development. Multi-node checks have used two daemons on one host; real checks on
two machines remain pending. Benchmark and policy validation varies by integration, and full-suite
equivalence with upstream evaluators is not established for every adapter. Native process runners
retain their own sandbox boundaries; a host process is not Docker isolation.

The current cleanup retires only Warm, Scenario, Curricula, Gate, Evolver and Transfer Matrix,
including their dedicated workflows and entrypoints. All other existing features remain, including
resource scheduling improvements, both HarnessGrad integrations, configuration history, task
splitting and notifications. Follow [status](docs/status.md) for implemented behavior and
[the cleanup inventory](docs/refactor-scope.md) and [upgrade guide](docs/guides/workflow-retirement.md)
for the removal boundary, restored configuration chain and historical-data handling.

<a id="notifications"></a>
<a id="documentation"></a>

## Documentation

| Topic | Guide |
| --- | --- |
| Agents and host plugins | [Plugin guide](plugin/README.md) |
| Benchmark preparation and adapters | [Preparation](docs/guides/benchmark-resources.md) · [Adapter guide](docs/guides/bench-adapter.md) |
| Embodied evaluation | [Quickstart](docs/guides/embodied-quickstart.md) · [Validation](docs/guides/embodied-compatibility.md) |
| External execution | [HarnessGrad tasks](docs/guides/harnessgrad-tasks.md) · [Whole experiments](docs/guides/harnessgrad.md) |
| Configuration history | [Versions, source notes and comparable results](docs/guides/configuration-history.md) |
| Notifications | [Feishu, platform webhooks and browser notifications](docs/guides/notifications.md) |
| Presentation | [Slides and attribution](docs/ppt/README.md) |
| Architecture and maintenance | [Design](docs/design.md) · [Status](docs/status.md) · [Documentation map](docs/README.md) |
| Packages and releases | [Release guide](docs/guides/releasing.md) · [Python distribution](packages/python/README.md) |

<a id="troubleshooting"></a>
<a id="development"></a>

## Development

Read [AGENTS.md](AGENTS.md). With Node 24 and pnpm 10:

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm orbit doctor
pnpm verify
```

`orbit doctor` checks local prerequisites. For Docker output-permission issues, see
[userns-remap and rootless Docker](docs/guides/docker-userns-remap.md).
Report reproducible problems through [GitHub Issues](https://github.com/zjunlp/Orbit/issues).

<a id="acknowledgements"></a>
<a id="license"></a>

## Attribution and license

Orbit's `harbor` adapter reads the task format defined by
[Harbor](https://github.com/harbor-framework/harbor). It is an independent implementation; score
comparability depends on the recorded checks for each integration.

Original source: [MIT](LICENSE) © 2026 ZJUNLP. Bundled dependencies retain their licenses; see
[third-party notices](THIRD_PARTY_NOTICES.md). The [presentation](docs/ppt/README.md#来源与许可)
uses its separate license.
