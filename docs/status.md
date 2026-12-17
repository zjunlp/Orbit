# Orbit status

Updated 2026-12-17. [Current design](design.md) · [Target architecture](architecture.md) · [Scheduling plan](scheduling.md) · [Docs](README.md).

**Positioning.** Two mainlines: **(A)** onboard benchmarks and agents and evaluate them Harbor-style; **(B)** schedule resources to speed up agent evaluation and large-scale RSI experiments. Other implemented features are maintained, not expanded.

## Mainline A: benchmark onboarding and evaluation

- **Evaluation.** One adapter protocol (`harbor`, `manifest`, `sdk`, `native`), task/configuration/sample identity, independent validity, native verification, calibration, report revisions, comparison, rescore and consolidation. Task splitting, frozen files, configuration history/lineage, digests and submission guards are core.
- **Adapters.** [63 families, 65 integrations](catalog.md) with CLI and Web execution filters. Four direct Harbor and three bridge recipes require a version-checked official Python. [Verified and Terminal-Bench 4.1.1](tasks/20261217-swe-tb411.md) have pinned preparation and image inventories. Hub revision 6 checks all 66 tasks. Use `bench coverage --method` to inspect restrictions. [Embodied validation](guides/embodied-compatibility.md).
- **[D2](tasks/20261215-d2-benchmark-core.md).** Static path discovery, preparation previews, task-level CUA restrictions and local onboarding inspection. Harbor, SWE-bench and HumanEval declare inputs for content checks. Four CLI/HarnessGrad workspace controls and a FlashRSI HumanEval text control ran with deterministic offline solvers.
- **Harbor.** [Official Trials](tasks/20261214-retire-ts-harbor.md) are the sole execution path for all seven integrations. One process Run owns each attempt. Old TS registrations must be updated before use. Historical reports remain readable. No Harbor rescore. Real model, GPU and full-suite equivalence remain unverified.
- **[Datasets and reproducibility](tasks/20261217-dataset-pull-experiment-config.md).** `orbit pull <id>[@version]` downloads 63 catalog datasets (curated pinned releases plus recipe sources) or `hf:`/Git/https sources as a Run, checks content and registers versions; preparation reuses them. CLI methods can pin Agent releases (`orbit agent install`). `orbit bench export-config` and `rerun` record and resubmit benchmark content, dataset versions, tasks, methods and releases.
- **Agents.** Twelve built-ins plus custom definitions. Per-task compatibility and daemon preflight are available in CLI, SDK and Web. Real runs cover Codex, Claude Code and dsh; the other nine are unverified. Codex/Claude Code have native ATIF conversion.
- **RSI frameworks.** [Evaluation SDK and framework plugins](guides/rsi-evaluation.md) share registered CLIs, editable bundles and source candidates. Exact Harness packages can be relocated and pinned for replay. Orbit returns official reports after cleanup. SWE-bench workspace candidates receive public issue/base metadata and benchmark-owned Git patch collection; transient completion and artifact reads are retried without resubmission. Frameworks keep splits, selection and methods.
- **Evidence.** Logs, metrics, artifacts, ATIF adoption/conversion, token accounting and local Web review. Report revisions freeze verdicts and pin trajectory versions; replaced trajectories are kept. [Evidence queries](guides/evidence.md) page scores and per-sample evidence of one revision for CLI, HTTP and the SDK `EvaluationResult`, sharing selection with exports. Both [reference plugins](../integrations/rsi/README.md) read pinned feedback, including declared solve JSON/JSONL.

## Mainline B: resources and efficiency

- **Implemented.** One daemon/state writer and Run lifecycle (Docker and native process runners, snapshots, sweeps, preflight, timeouts, cancellation, durable ending phases, confirmed cleanup); GPU exclusive/shared reservations and role allocation, CPU/RAM/device accounting, external-use detection, queue capacity protection, startup/disk limits, live Docker concurrency limits, measured usage and retained phase timing events; request identities and restart recovery; bounded Docker [checkpoints](guides/checkpoints.md); worker placement, code bundles, datasets and mirrored records.
- **[Feedback scheduling](guides/feedback-scheduling.md).** Opt-in local Run ordering across ready Jobs, historical SDK forecasts, conditional successor workload and same-state policy comparisons. Default admission stays unchanged. Production speedup and quality remain unverified.
- **Planned.** [Scheduling plan](scheduling.md) P0–P3 covers profiling and replay, verify preparation, prefetch, adaptive admission, endpoint limits, environment templates, memory elasticity, placement and evaluation budgets.
- **Measured motivation.** A real SWE-bench Verified RSI run was bounded by container start throughput and conservative memory reservations, with evaluation resources idle during improvement; model serving did not queue.

## Validation and gaps

- **Prior validation.** [SWE-bench Verified](tasks/20261207-swebench-verified-rsi.md) records a passing `pnpm verify`, sampled calibration and native parity, a real HarnessGrad improvement and held-out loop, audits and confirmed cleanup. This covers the integration only.
- **Architecture.** Four layers with [dependency checks](refactoring.md) cover API, BENCH, RUNS and EXEC. Exact identity, including the profile model and credential kind, is pinned at Run start. `bench run --expect-identity` refuses daemons that do not check pins. For JSON or SDK submissions with `expectedIdentities`, first confirm the daemon advertises `bench.expectedIdentities`. Compose creations of one Run plan one at a time. [D3](evaluation-engine.md) links accepted Runs to Trials atomically, retains attempts and publishes report revisions on cleanup. Pending publication survives restart. Scheduling replay is still open.
- **RSI limits.** Candidate execution is same-host Docker with prepared dependencies. FlashRSI supports ordered split manifests and registered CLIs on workspace tasks with public prompts and mean scoring. Source candidates still require text input. HarnessGrad resumes by round and FlashRSI requires a stable call ID for replay. Live budgets and SICA statistical selection remain unverified.
- **Real validation gaps.** Two-machine placement; several GUI/KVM/GPU integrations; full-suite parity for every adapter.
- **Known issues.** Docker userns-remap/rootless output-permission adaptation is missing; independent users' daemons can lease the same free GPU.
- **Auxiliary (maintained).** Notifications and Feishu read-only bots, folders, Run setup reuse, npm/PyPI distribution and agent plugins. Retired workflows (Warm, Scenario, Curricula, Gate, Evolver, Transfer Matrix, HarnessGrad commands) stay rejected with readable history.

## Next

1. [Next](refactoring.md#phase-d) repeat native comparisons and measure throughput beyond the sampled SWE controls on two repositories. Live Codex rows require model authorization and a container network route.
2. Mainline B needs equal-budget comparisons against FIFO and feedback-first on independent live workloads. P1 covers startup and admission, progress streaming and batch reads tied to report revisions ([scheduling §9](scheduling.md)).
