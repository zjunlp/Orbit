# Orbit status

Updated 2026-12-07. Architecture: [design](design.md). Inventory: [scope cleanup](refactor-scope.md). Docs: [map](README.md).

**Positioning.** Unified execution, resource scheduling and traceable results for agent experiments and evaluations, with support for external RSI frameworks.
**Cleanup.** Warm, Scenario, Curricula, Gate, Evolver and Transfer Matrix are retired; configuration history remains. The RSI evaluation SDK replaces native task delegation without changing retained Runs.

## Retained capabilities

- **Execution.** One daemon/state writer and Run lifecycle; Docker and native process runners, code snapshots, images, mounts, sweeps, preflight, timeouts, cancellation, durable ending phases and confirmed cleanup. Process execution retains the native runner's sandbox boundary.
- **Resources.** GPU exclusive/shared reservations, CPU/RAM/device accounting, external-use detection, queue capacity protection, startup/disk limits, measured usage and resource advice. Shared GPU memory is accounting, not a hard CUDA limit.
- **Recovery.** Request identities and lookup, daemon restart recovery, remote cancellation and cleanup; bounded local Docker [checkpoints](guides/checkpoints.md). Application progress requires application checkpoints.
- **Evaluation.** One adapter protocol, task/configuration/sample identity, independent validity, native verification, calibration, report revisions, comparison, rescore and consolidation. Task splitting, frozen files, configuration history/lineage, digests and submission guards remain core; the configuration chain is restored.
- **Agents.** Twelve built-in definitions plus custom definitions and auth. Recorded real runs cover Codex, Claude Code and dsh; the other nine definitions remain unverified. Codex/Claude Code have native ATIF conversion.
- **Adapters.** Code, research, tools, GUI and embodied integrations; catalog, preparation and native Policy support remain adapter-level capabilities. Coverage is described in [catalog](catalog.md) and [embodied validation](guides/embodied-compatibility.md).
- **Evidence.** Logs, metrics, artifacts, notes/folders, ATIF adoption/conversion/export, token accounting, full-history search and local Web review of Runs, evaluations and resources.
- **RSI evaluation.** [Evaluation SDK and framework plugins](guides/rsi-evaluation.md) submit candidate/task selections to existing Bench jobs. Orbit executes benchmark preparation, solve and independent verification, then returns official reports and artifacts after cleanup. Frameworks retain splits, selection and RSI methods. Old native trial/rollout delegation is removed.
- **Other retained features.** Feishu bots, platform notifications, browser notifications, task splitting, configuration views, catalog/onboarding and presentation assets stay in scope.
- **Workers.** Node placement, code bundles, named datasets, mirrored records and proxied artifacts. Multi-node validation has used two daemons on one host, not two machines.
- **Distribution.** CLI/daemon/Web published on npm as `@zjunlp/orbit` and PyPI as `zjunlp-orbit`, with two skills and four host installers. pip/uv supply the same runtime ([guide](../packages/python/README.md)); independent GitHub Release workflows verify and publish through npm/PyPI OIDC, with live publication and registry installation verified ([release guide](guides/releasing.md)).

## Validation and remaining gaps

- **Validation.** Unified RSI evaluation passed full `pnpm verify` (1,726 tests; 46 conditional skips; bounded test concurrency), npm/pip/uv package checks, patched framework regression and a 21-Run real Docker offline acceptance script plus final shim regressions. Task-owned leases and Docker resources were cleared. See the [evaluation record](tasks/20261207-rsi-benchmark-evaluation.md); these controls do not establish live-model or full-suite benchmark parity.
- **Retirement compatibility.** New Warm requests and retired Scenario execution are rejected; legacy metadata, registrations, snapshots and evidence tables remain readable. A new migration triggers the existing consistent backup; active retired work follows existing cancellation/cleanup. See the [upgrade guide](guides/workflow-retirement.md).
- **Configuration restoration.** History/lineage, Configurations, source notes and expected-revision guards are restored across contracts, API, CLI, Web and tests. Shared task splitting, resources, HarnessGrad and notifications remain.
- **RSI limits.** Candidate execution is same-host Docker with explicitly prepared dependencies. FlashRSI currently supports text input with public prompts and compatible mean scoring. Whole-RSI orchestration, automatic checkpoint/Ticket association, live budgets, visual/diagnostic objects and real model/GPU parity are unverified or unsupported. SWE-bench adapter remains Lite-test, not Verified.
- **Real validation.** Two-machine placement; several GUI/KVM/GPU integrations; full-suite parity for every adapter. See individual guides for checked scope; sampled calibration is not full-suite equivalence.
- **Known issues.** Docker userns-remap/rootless output-permission adaptation is missing; independent users' daemons can lease the same free GPU.

## Next

1. Release the integrated evaluation SDK through the existing package workflow when requested.
2. Validate retained execution paths, then improve benchmark evaluation integration and resource scheduling from actual use.
