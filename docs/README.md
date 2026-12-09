# Orbit documentation map

Orbit has two mainlines: **(A) onboard benchmarks and evaluate agents**, Harbor-style, and
**(B) schedule resources to speed up agent evaluation and large-scale RSI experiments**.
Rules for keeping documents are in [AGENTS.md §5](../AGENTS.md).

| Document | Purpose | Authority |
| --- | --- | --- |
| [design.md](design.md) | Architecture, contracts, module boundaries, decisions | Only source for design; update in the same branch as the change |
| [scheduling.md](scheduling.md) | Mainline B: resource scheduling and evaluation-efficiency design and plan | Target design and phased plan; implemented parts move into design.md |
| [status.md](status.md) | What works now, main gaps, next steps | Current state; replace, never append history |
| [catalog.md](catalog.md) | How to read the benchmark product library | Data lives in `packages/orbit/src/bench/benchmarks/` |
| [guides/](#guides) | How to use an implemented feature | Implemented behavior only |
| [tasks/](tasks/README.md) | One record per feature or substantive fix, indexed by topic | Historical; not updated after completion |

## Describing a benchmark

Every benchmark is described by three things (design §9.10):

1. **Classification**: the six dimensions (design §9.17).
2. **Integration**: method `harbor`, `manifest`, `sdk` or `native` (design §9.14), execution kind (design §9.3) and the concrete adapter.
3. **Validation**: the calibration record (empty / oracle / repeat / cleanup / rescore). Only facts, no grades.

## Guides

| Topic | Guides |
| --- | --- |
| A. Onboard benchmarks | [Discover and onboard](guides/benchmark-onboarding.md) · [Add a benchmark](guides/bench-adapter.md) · [Prepare resources](guides/benchmark-resources.md) · [Availability of original protocols](guides/benchmark-availability.md) · [Python SDK](../examples/sdk/README.md) · [Adapter examples](../examples/bench-adapters/) · [TextArena](guides/textarena.md) · [HLE with tools](../examples/bench-adapters/hle/) · [Embodied First Exam](guides/embodied-first-exam.md) |
| A. Run and review evaluations | [Frozen task sets](guides/task-sets.md) · [Evaluation history](guides/evaluation-history.md) · [Evaluation request recovery](guides/evaluation-recovery.md) · [Configuration history](guides/configuration-history.md) · [GUI evaluation in Web](guides/gui-bench-web.md) · [Trajectories](guides/trajectories.md) · [Trajectory export](guides/trajectory-export.md) |
| A. Embodied evaluations | [Quickstart](guides/embodied-quickstart.md) · [Coverage and model runs](guides/embodied-compatibility.md) · [Setup by benchmark](../examples/bench-adapters/embodied/README.md) · [Fixed batches](guides/embodied-batches.md) · [LIBERO suites](guides/libero-suites.md) · [Policy and benchmark onboarding](guides/embodied-onboarding.md) · [Policy integration checks](guides/policy-integration-checks.md) · [Development checks](guides/embodied-development.md) |
| A/B. RSI frameworks | [Benchmark evaluation SDK and framework plugins](guides/rsi-evaluation.md) |
| B. Resources and machines | [GPU memory sharing](guides/gpu-memory-sharing.md) · [CPU scheduling](guides/cpu-scheduling.md) · [Checkpoints](guides/checkpoints.md) · [Multi-node](guides/multi-node.md) · [Docker userns-remap](guides/docker-userns-remap.md) |
| Runs | [Reuse a Run setup](guides/run-setup-reuse.md) · [Log previews](guides/log-preview.md) |
| Auxiliary | [Agent plugins](../plugin/README.md) · [Notifications](guides/notifications.md) · [pip / uv](../packages/python/README.md) |
| Maintainers | [Releasing](guides/releasing.md) · [Workflow retirement and upgrade](guides/workflow-retirement.md) · [Conversation performance checks](guides/conversation-performance.md) |
