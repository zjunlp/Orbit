# Orbit status

Updated 2026-12-07. Architecture: [design](design.md). Inventory: [scope cleanup](refactor-scope.md). Docs: [map](README.md).

**Positioning.** Unified execution, resource scheduling and traceable results for agent experiments and evaluations, with support for external RSI frameworks.
**Cleanup.** Only Warm, Scenario, Curricula, Gate, Evolver and Transfer Matrix are retired; all other existing features stay. `refactor/simplify-rsi-eval-core` implements these removals and restores the configuration chain. Full diff review and verification are complete.

## Retained capabilities

- **Execution.** One daemon/state writer and Run lifecycle; Docker and native process runners, code snapshots, images, mounts, sweeps, preflight, timeouts, cancellation, durable ending phases and confirmed cleanup. Process execution retains the native runner's sandbox boundary.
- **Resources.** GPU exclusive/shared reservations, CPU/RAM/device accounting, external-use detection, queue capacity protection, startup/disk limits, measured usage and resource advice. Shared GPU memory is accounting, not a hard CUDA limit.
- **Recovery.** Request identities and lookup, daemon restart recovery, remote cancellation and cleanup; bounded local Docker [checkpoints](guides/checkpoints.md). Application progress requires application checkpoints.
- **Evaluation.** One adapter protocol, task/configuration/sample identity, independent validity, native verification, calibration, report revisions, comparison, rescore and consolidation. Task splitting, frozen files, configuration history/lineage, digests and submission guards remain core; the configuration chain is restored.
- **Agents.** Twelve built-in definitions plus custom definitions and auth. Recorded real runs cover Codex, Claude Code and dsh; the other nine definitions remain unverified. Codex/Claude Code have native ATIF conversion.
- **Adapters.** Code, research, tools, GUI and embodied integrations; catalog, preparation and native Policy support remain adapter-level capabilities. Coverage is described in [catalog](catalog.md) and [embodied validation](guides/embodied-compatibility.md).
- **Evidence.** Logs, metrics, artifacts, notes/folders, ATIF adoption/conversion/export, token accounting, full-history search and local Web review of Runs, evaluations and resources.
- **External tasks.** Both the [HarnessGrad whole-experiment wrapper](guides/harnessgrad.md) and [per-task executor](guides/harnessgrad-tasks.md) are retained. Per-task execution preserves native scoring while Orbit owns each uncached task's Run and lease. Offline actors with real Runs exercised the bridge; live-model/GPU experiments remain unverified.
- **Other retained features.** Feishu bots, platform notifications, browser notifications, task splitting, configuration views, catalog/onboarding and presentation assets stay in scope.
- **Workers.** Node placement, code bundles, named datasets, mirrored records and proxied artifacts. Multi-node validation has used two daemons on one host, not two machines.
- **Distribution.** npm CLI/daemon/Web, two skills and four host installers; thin Python wheel/sdist packaging for the same runtime ([guide](../packages/python/README.md)). A separate GitHub Release workflow verifies Python artifacts before publishing through PyPI OIDC; Trusted Publisher/environment setup and the first live publication remain pending ([release guide](guides/releasing.md)).

## Validation and remaining gaps

- **Validation.** Full `pnpm verify` passed (1,707 tests; 46 default skips). Four real Docker checks, seven Chromium checks, npm package smoke and Python wheel/sdist installation smoke passed. Browser fixture checks and unrun GPU/model/multi-host scope are identified in the [task record](tasks/20261206-six-workflow-retirement.md).
- **Retirement compatibility.** New Warm requests and retired Scenario execution are rejected; legacy metadata, registrations, snapshots and evidence tables remain readable. A new migration triggers the existing consistent backup; active retired work follows existing cancellation/cleanup. See the [upgrade guide](guides/workflow-retirement.md).
- **Configuration restoration.** History/lineage, Configurations, source notes and expected-revision guards are restored across contracts, API, CLI, Web and tests. Shared task splitting, resources, HarnessGrad and notifications remain.
- **Not implemented.** Universal external RSI SDK and FlashRSI-specific integration. These are not advertised as current support. Environment pools, slots and preemption require concrete demand before implementation.
- **Real validation.** Two-machine placement; several GUI/KVM/GPU integrations; full-suite parity for every adapter. See individual guides for checked scope; sampled calibration is not full-suite equivalence.
- **Known issues.** Docker userns-remap/rootless output-permission adaptation is missing; independent users' daemons can lease the same free GPU.

## Next

1. Release the reviewed cleanup through the existing package workflow when requested.
2. Validate retained execution paths, then improve external task integration and resource scheduling from actual use.
