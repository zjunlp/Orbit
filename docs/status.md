# Orbit status

Updated 2026-12-09. Architecture: [design](design.md). Scheduling plan: [scheduling](scheduling.md). Docs: [map](README.md).

**Positioning.** Two mainlines: **(A)** onboard benchmarks and agents and evaluate them Harbor-style; **(B)** schedule resources to speed up agent evaluation and large-scale RSI experiments. Other implemented features are maintained, not expanded.

## Mainline A: benchmark onboarding and evaluation

- **Evaluation.** One adapter protocol (`harbor`, `manifest`, `sdk`, `native`), task/configuration/sample identity, independent validity, native verification, calibration, report revisions, comparison, rescore and consolidation. Task splitting, frozen files, configuration history/lineage, digests and submission guards are core.
- **Adapters.** Code, research, tools, GUI and embodied integrations; catalog, preparation and native Policy support are adapter-level. Coverage: [catalog](catalog.md), [embodied validation](guides/embodied-compatibility.md).
- **Embodied evaluation.** Registrations distinguish benchmark protocols from policy-specific recipes. Reports show declared coverage, grouped metrics and quota checks separately from the selected plan. [Protocol coverage and remaining gaps](guides/embodied-compatibility.md#benchmark-接入范围) lists 27 Policy and five Agent benchmarks.
- **Agents.** Twelve built-in definitions plus custom definitions and auth. Real runs cover Codex, Claude Code and dsh; the other nine are unverified. Codex/Claude Code have native ATIF conversion.
- **RSI frameworks.** [Evaluation SDK and framework plugins](guides/rsi-evaluation.md) submit candidate/task selections to Bench jobs; Orbit runs preparation, solve and independent verification and returns official reports after cleanup. SWE-bench workspace candidates receive public issue/base metadata and benchmark-owned Git patch collection; transient completion and artifact reads are retried without resubmission. Frameworks keep splits, selection and methods.
- **Evidence.** Logs, metrics, artifacts, ATIF adoption/conversion/export, token accounting, search and local Web review of Runs, evaluations and resources.

## Mainline B: resources and efficiency

- **Implemented.** One daemon/state writer and Run lifecycle (Docker and native process runners, snapshots, sweeps, preflight, timeouts, cancellation, durable ending phases, confirmed cleanup); GPU exclusive/shared reservations and role allocation, CPU/RAM/device accounting, external-use detection, queue capacity protection, startup/disk limits, live Docker concurrency limits, measured usage and retained phase timing events; request identities and restart recovery; bounded Docker [checkpoints](guides/checkpoints.md); worker placement, code bundles, datasets and mirrored records.
- **Planned.** [Scheduling plan](scheduling.md) P0–P3: profiling and trace replay; verify pre-creation, image prefetch, measured reservations and adaptive start gate; workload declarations, sibling-batch merging, endpoint limits and environment templates; memory elasticity, multi-node scoring, slack filling and evaluation budgets. Nothing in the plan is implemented yet.
- **Measured motivation.** A real SWE-bench Verified RSI run was bounded by container start throughput and conservative memory reservations, with evaluation resources idle during improvement; model serving did not queue.

## Validation and gaps

- **Validation.** Full `pnpm verify` passes. [SWE-bench Verified](tasks/20261207-swebench-verified-rsi.md) adds sampled official calibration/native parity, a real HarnessGrad improvement and held-out loop, audits and confirmed cleanup. Integration evidence, not full-suite parity or method efficacy.
- **RSI limits.** Candidate execution is same-host Docker with prepared dependencies. FlashRSI supports text input with public prompts and mean scoring. Live budgets, automatic checkpoint/Ticket association and SICA statistical selection are unsupported or unverified.
- **Real validation gaps.** Two-machine placement; several GUI/KVM/GPU integrations; full-suite parity for every adapter.
- **Known issues.** Docker userns-remap/rootless output-permission adaptation is missing; independent users' daemons can lease the same free GPU.
- **Auxiliary (maintained).** Notifications and Feishu read-only bots, folders, Run setup reuse, npm/PyPI distribution and agent plugins. Retired workflows (Warm, Scenario, Curricula, Gate, Evolver, Transfer Matrix, HarnessGrad commands) stay rejected with readable history.

## Next

1. Mainline B, P0: per-stage start timing, profiles, timeline export and a replay simulator ([scheduling §9](scheduling.md)).
2. Mainline B, P1: verify pre-creation, image prefetch, measured reservations, adaptive start gate and streamed results.
3. Mainline A: continue onboarding through the integration layer (design §7.6) and verify the remaining agent definitions.
