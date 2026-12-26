# Orbit documentation map

Read the [Orbit user guide](https://zjunlp.github.io/Orbit/guide/?lang=en)
or [中文使用手册](https://zjunlp.github.io/Orbit/guide/).

| Goal | Start here |
| --- | --- |
| Install and run the CPU example | [Quickstart](../README.md#quickstart) · [中文快速开始](../README.zh-CN.md#quickstart) · [Troubleshooting](https://zjunlp.github.io/Orbit/guide/?lang=en#faq) |
| Choose a disk before the first launch | [Check the installed version and paths](https://zjunlp.github.io/Orbit/guide/?lang=en#install-data) · [Storage and backups for this checkout](guides/local-data.md) |
| Upgrade an existing installation | [Upgrade by installer](https://zjunlp.github.io/Orbit/guide/?lang=en#install-upgrade) · [升级已有安装](https://zjunlp.github.io/Orbit/guide/#install-upgrade) · [Migrate Harbor registrations](guides/benchmark-resources.md#harbor-task-registrations) |
| Run your own evaluation | [Find a benchmark](catalog.md) · [Prepare resources](guides/benchmark-resources.md) · [Choose an agent](../README.md#agent-integration) |
| Verify a score | [Inspect the example report](https://zjunlp.github.io/Orbit/?lang=en#report) · [Query evidence](guides/evidence.md) |

## Engineering references

Orbit has two mainlines: **(A) onboard benchmarks and evaluate agents**, Harbor-style, and
**(B) schedule resources to speed up agent evaluation and large-scale RSI experiments**.
Rules for keeping documents are in [AGENTS.md §5](../AGENTS.md).

| Document | Purpose | Authority |
| --- | --- | --- |
| [design.md](design.md) | Architecture, contracts, module boundaries, invariants, decisions | Only source for design; update in the same branch as the change; no UI, edge-case or per-benchmark detail |
| [architecture.md](architecture.md) | Target architecture, state ownership, Harness reuse, evidence and [migration checks](architecture.md#migration) | Design direction and planned acceptance tests. Current contracts live in design.md |
| [refactoring.md](refactoring.md) | Evaluation-core refactor: audit conclusions, module dispositions, decisions, phased plan and progress | Plan and progress of the refactor; implemented contracts move into design.md |
| [evaluation-engine.md](evaluation-engine.md) | D3 attempts, recovery and report publication | Adopted Runs, atomic publication, read-only selectors and D4 handoff |
| [benchmark-design.md](benchmark-design.md) | D2 benchmark selection, preparation, versioning and RSI acceptance plan | Proposal and dated inventory. Current contracts live in design.md |
| [scheduling-model.md](scheduling-model.md) | Mainline B: what Orbit knows, what each task supplies and when feedback is ready | Problem formulation and worked examples. Proposed inputs are separate from current contracts |
| [scheduling.md](scheduling.md) | Mainline B: resource scheduling and evaluation-efficiency design and plan | Target design and phased plan; implemented parts move into design.md |
| [scheduling-scenarios.md](scheduling-scenarios.md) | Mainline B: taxonomy of RSI resource scheduling scenarios and constraints | Problem catalog and scenario input for scheduling.md |
| [status.md](status.md) | What works now, main gaps, next steps | Current state; replace, never append history |
| [catalog.md](catalog.md) | How to read the benchmark product library | Data lives in `packages/orbit/src/bench/library/benchmarks/` |
| [guides/](#guides) | How to use an implemented feature | Implemented behavior only |
| [tasks/](tasks/README.md) | One record per feature or substantive fix, indexed by topic | Historical; not updated after completion |

## Describing a benchmark

Every benchmark is described by three things (design §7.7):

1. **Classification**: the six dimensions ([taxonomy guide](guides/benchmark-taxonomy.md)).
2. **Integration**: method `harbor`, `manifest`, `sdk` or `native` (design §7.6), execution kind (design §7.9) and the concrete adapter.
3. **Validation**: the calibration record (empty / oracle / repeat / cleanup / rescore). Only facts, no grades.

## Guides

| Topic | Guides |
| --- | --- |
| A. Onboard benchmarks | [Discover and onboard](guides/benchmark-onboarding.md) · [Add a benchmark](guides/bench-adapter.md) · [Six-dimension taxonomy](guides/benchmark-taxonomy.md) · [Prepare resources](guides/benchmark-resources.md) · [Pull datasets](guides/datasets.md) · [Availability of original protocols](guides/benchmark-availability.md) · [Python SDK](../examples/sdk/README.md) · [Adapter examples](../examples/bench-adapters/) · [TextArena](guides/textarena.md) · [HLE with tools](../examples/bench-adapters/hle/) · [Embodied First Exam](guides/embodied-first-exam.md) |
| A. Run and review evaluations | [Frozen task sets](guides/task-sets.md) · [Evaluation history](guides/evaluation-history.md) · [Evaluation request recovery](guides/evaluation-recovery.md) · [Configuration history](guides/configuration-history.md) · [GUI evaluation in Web](guides/gui-bench-web.md) · [Trajectories](guides/trajectories.md) · [Trajectory export](guides/trajectory-export.md) · [Scores and evidence](guides/evidence.md) · [Agent releases and experiment configs](guides/experiment-config.md) |
| A. Embodied evaluations | [Quickstart](guides/embodied-quickstart.md) · [Coverage and model runs](guides/embodied-compatibility.md) · [Setup by benchmark](../examples/bench-adapters/embodied/README.md) · [Fixed batches](guides/embodied-batches.md) · [LIBERO suites](guides/libero-suites.md) · [Policy and benchmark onboarding](guides/embodied-onboarding.md) · [Policy integration checks](guides/policy-integration-checks.md) · [Development checks](guides/embodied-development.md) |
| A/B. RSI frameworks | [Benchmark evaluation SDK and framework plugins](guides/rsi-evaluation.md) |
| B. Resources and machines | [Scheduling measurement and replay](guides/scheduling-measurement.md) · [GPU memory sharing](guides/gpu-memory-sharing.md) · [CPU scheduling](guides/cpu-scheduling.md) · [Sampling intervals and history](guides/sampling.md) · [Schedule traces](guides/schedule-trace.md) · [Feedback scheduling](guides/feedback-scheduling.md) · [Checkpoints](guides/checkpoints.md) · [Multi-node](guides/multi-node.md) · [Docker userns-remap](guides/docker-userns-remap.md) |
| Local storage | [Directories, upgrades and backups](guides/local-data.md) |
| Distribution & plugins | [Agent plugins](../plugin/README.md) · [pip / uv](../packages/python/README.md) · [Releasing](guides/releasing.md) |

## Preview the website locally

Open the [homepage](index.html) or [manual](guide/index.html) from a checkout. To test navigation
over HTTP, run `python3 -m http.server 8179 --bind 127.0.0.1 --directory docs` from the repository
root and open [English](http://127.0.0.1:8179/?lang=en) or [中文](http://127.0.0.1:8179/).
