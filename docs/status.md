# Orbit status

Updated 2026-12-14. [Current design](design.md) · [Target architecture](architecture.md) · [Scheduling plan](scheduling.md) · [Docs](README.md).

**Positioning.** Two mainlines: **(A)** onboard benchmarks and agents and evaluate them Harbor-style; **(B)** schedule resources to speed up agent evaluation and large-scale RSI experiments. Other implemented features are maintained, not expanded.

## Mainline A: benchmark onboarding and evaluation

- **Evaluation.** One adapter protocol (`harbor`, `manifest`, `sdk`, `native`), task/configuration/sample identity, independent validity, native verification, calibration, report revisions, comparison, rescore and consolidation. Task splitting, frozen files, configuration history/lineage, digests and submission guards are core.
- **Adapters.** [63 families, 65 integrations](catalog.md) with CLI and Web execution filters. Four direct Harbor and three bridge recipes require a version-checked official Python. [Terminal-Bench controls](tasks/20261214-benchmark-routes.md) cover selected Git tasks. Task digests match Hub for Science (70/70 at revision 10) and differ for 4.0 (0/66 at revision 4). Use `bench coverage --method` to inspect restrictions. [Embodied validation](guides/embodied-compatibility.md).
- **Harbor runtimes.** [Migration](tasks/20261214-harbor-migration.md) uses one official Harbor Trial per process Run. No runtime fallback. TextArena records supported game conversations. Bridges preserve native validity and metrics. Old registrations and explicit `runtime=orbit` comparisons retain TS. Check per-method coverage, image pins, resource limits and verifier requirements before migrating. Real model, GPU and full-suite equivalence remain unverified.
- **Agents.** Twelve built-in definitions plus custom definitions and auth. Real runs cover Codex, Claude Code and dsh; the other nine are unverified. Codex/Claude Code have native ATIF conversion.
- **RSI frameworks.** [Evaluation SDK and framework plugins](guides/rsi-evaluation.md) submit candidate/task selections to Bench jobs; Orbit runs preparation, solve and independent verification and returns official reports after cleanup. SWE-bench workspace candidates receive public issue/base metadata and benchmark-owned Git patch collection; transient completion and artifact reads are retried without resubmission. Frameworks keep splits, selection and methods.
- **Evidence.** Logs, metrics, artifacts, ATIF adoption/conversion/export, token accounting, search and local Web review of Runs, evaluations and resources.

## Mainline B: resources and efficiency

- **Implemented.** One daemon/state writer and Run lifecycle (Docker and native process runners, snapshots, sweeps, preflight, timeouts, cancellation, durable ending phases, confirmed cleanup); GPU exclusive/shared reservations and role allocation, CPU/RAM/device accounting, external-use detection, queue capacity protection, startup/disk limits, live Docker concurrency limits, measured usage and retained phase timing events; request identities and restart recovery; bounded Docker [checkpoints](guides/checkpoints.md); worker placement, code bundles, datasets and mirrored records.
- **Planned.** [Scheduling plan](scheduling.md) P0–P3 covers profiling and replay, verify preparation, prefetch, adaptive admission, interleaving ready Runs across Jobs, endpoint limits, environment templates, memory elasticity, placement and evaluation budgets.
- **Measured motivation.** A real SWE-bench Verified RSI run was bounded by container start throughput and conservative memory reservations, with evaluation resources idle during improvement; model serving did not queue.

## Validation and gaps

- **Prior validation.** [SWE-bench Verified](tasks/20261207-swebench-verified-rsi.md) records a passing `pnpm verify`, sampled calibration and native parity, a real HarnessGrad improvement and held-out loop, audits and confirmed cleanup. This covers the integration only.
- **Architecture.** The code follows the four logical layers (API, BENCH, RUNS, EXEC) with boundary rules per layer; the mapping and remaining gaps are in [refactoring.md](refactoring.md) §2.3. Exact identity, including the profile model and credential kind, is pinned at Run start, and `bench run --expect-identity` refuses daemons that do not check pins. For JSON or SDK submissions with `expectedIdentities`, first confirm the daemon advertises `bench.expectedIdentities`. Report-revision exports and the SDK accept only reports that match the results one to one. Compose creations of one Run plan one at a time. Still open: Attempts as entities, explicit report publishing, feedback authorization for RSI, and replayable scheduling policies.
- **RSI limits.** Candidate execution is same-host Docker with prepared dependencies. FlashRSI supports text input with public prompts and mean scoring. Live budgets, automatic checkpoint/Ticket association and SICA statistical selection are unsupported or unverified.
- **Real validation gaps.** Two-machine placement; several GUI/KVM/GPU integrations; full-suite parity for every adapter.
- **Known issues.** Docker userns-remap/rootless output-permission adaptation is missing; independent users' daemons can lease the same free GPU.
- **Auxiliary (maintained).** Notifications and Feishu read-only bots, folders, Run setup reuse, npm/PyPI distribution and agent plugins. Retired workflows (Warm, Scenario, Curricula, Gate, Evolver, Transfer Matrix, HarnessGrad commands) stay rejected with readable history.

## Next

1. The refactor is merged into main (`605c1297`) as the development baseline. Next, module-by-module refinement (phase D in [refactoring.md](refactoring.md)): Agent/Harness, Benchmark/adapters, Evaluation Engine, Harbor runtime, evidence, RSI SDK, scheduling. Codex rows of the [eight combinations](architecture.md#migration) need authorization for real model calls and a container network route.
2. Mainline B starts in parallel with P0 timing, profiles and replay. P1 covers startup and admission, progress streaming and batch reads tied to report revisions ([scheduling §9](scheduling.md)).
