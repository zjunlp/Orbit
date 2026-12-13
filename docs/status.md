# Orbit status

Updated 2026-12-13. [Current design](design.md) · [Target architecture](architecture.md) · [Scheduling plan](scheduling.md) · [Docs](README.md).

**Positioning.** Two mainlines: **(A)** onboard benchmarks and agents and evaluate them Harbor-style; **(B)** schedule resources to speed up agent evaluation and large-scale RSI experiments. Other implemented features are maintained, not expanded.

## Mainline A: benchmark onboarding and evaluation

- **Evaluation.** One adapter protocol (`harbor`, `manifest`, `sdk`, `native`), task/configuration/sample identity, independent validity, native verification, calibration, report revisions, comparison, rescore and consolidation. Task splitting, frozen files, configuration history/lineage, digests and submission guards are core.
- **Adapters.** Code, research, tools, GUI and embodied integrations; catalog, preparation and native Policy support are adapter-level. Coverage: [catalog](catalog.md), [embodied validation](guides/embodied-compatibility.md).
- **Harbor runtimes.** Registrations pick Orbit's TypeScript Harbor runtime (default, also the comparison baseline) or `runtime=official`: one official Harbor Trial per Orbit Trial inside a process Run whose docker shim labels and leases every compose project. The official runtime is a verified pilot for oracle/empty on single-step tasks (separate verifier, cancel, restart, unreleased-environment gate); CLI Agents, GPU tasks and multi-step tasks are not yet wired or run.
- **Agents.** Twelve built-in definitions plus custom definitions and auth. Real runs cover Codex, Claude Code and dsh; the other nine are unverified. Codex/Claude Code have native ATIF conversion.
- **RSI frameworks.** [Evaluation SDK and framework plugins](guides/rsi-evaluation.md) submit candidate/task selections to Bench jobs; Orbit runs preparation, solve and independent verification and returns official reports after cleanup. SWE-bench workspace candidates receive public issue/base metadata and benchmark-owned Git patch collection; transient completion and artifact reads are retried without resubmission. Frameworks keep splits, selection and methods.
- **Evidence.** Logs, metrics, artifacts, ATIF adoption/conversion/export, token accounting, search and local Web review of Runs, evaluations and resources.

## Mainline B: resources and efficiency

- **Implemented.** One daemon/state writer and Run lifecycle (Docker and native process runners, snapshots, sweeps, preflight, timeouts, cancellation, durable ending phases, confirmed cleanup); GPU exclusive/shared reservations and role allocation, CPU/RAM/device accounting, external-use detection, queue capacity protection, startup/disk limits, live Docker concurrency limits, measured usage and retained phase timing events; request identities and restart recovery; bounded Docker [checkpoints](guides/checkpoints.md); worker placement, code bundles, datasets and mirrored records.
- **Planned.** [Scheduling plan](scheduling.md) P0–P3 covers profiling and replay, verify preparation, prefetch, adaptive admission, interleaving ready Runs across Jobs, endpoint limits, environment templates, memory elasticity, placement and evaluation budgets.
- **Measured motivation.** A real SWE-bench Verified RSI run was bounded by container start throughput and conservative memory reservations, with evaluation resources idle during improvement; model serving did not queue.

## Validation and gaps

- **Prior validation.** [SWE-bench Verified](tasks/20261207-swebench-verified-rsi.md) records a passing `pnpm verify`, sampled calibration and native parity, a real HarnessGrad improvement and held-out loop, audits and confirmed cleanup. This covers the integration only.
- **Architecture gaps.** Current revisions omit mounted dependency contents and CLI command templates. Job and Trial exports select the current solve. Report-pinned exports and general two-way Harness reuse remain targets. The refactor plan and its progress are in [refactoring.md](refactoring.md).
- **RSI limits.** Candidate execution is same-host Docker with prepared dependencies. FlashRSI supports text input with public prompts and mean scoring. Live budgets, automatic checkpoint/Ticket association and SICA statistical selection are unsupported or unverified.
- **Real validation gaps.** Two-machine placement; several GUI/KVM/GPU integrations; full-suite parity for every adapter.
- **Known issues.** Docker userns-remap/rootless output-permission adaptation is missing; independent users' daemons can lease the same free GPU.
- **Auxiliary (maintained).** Notifications and Feishu read-only bots, folders, Run setup reuse, npm/PyPI distribution and agent plugins. Retired workflows (Warm, Scenario, Curricula, Gate, Evolver, Transfer Matrix, HarnessGrad commands) stay rejected with readable history.

## Next

1. Refactor phases 2–4 ([refactoring.md](refactoring.md)): evaluation planning and exact Harness identity, report-pinned evidence, and the Harness connector that lets the official Harbor runtime run CLI Agents. After that, Mainline A continues with one H₀ through CLI and RSI, frozen dependencies and report-pinned evidence. Then check the workspace protocol and [eight combinations](architecture.md#migration). Existing integrations and Agent verification can proceed in parallel.
2. Mainline B starts in parallel with P0 timing, profiles and replay. P1 covers startup and admission, progress streaming and batch reads tied to report revisions ([scheduling §9](scheduling.md)).
