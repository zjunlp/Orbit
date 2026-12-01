# Share in-flight resource probes across scheduling and UI reads
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Avoid duplicate concurrent hardware probes and out-of-order cache replacement while keeping current leases and startup admission authoritative in every response.

## Changes
- Coalesce resource refreshes in the existing RunService; retain its two-second completed-report cache and clear a settled probe on success or failure. Failure does not renew old measurements.
- Recompute CPU/RAM/GPU capacity and startup limits from current state after the shared probe, including leases changed while it was pending. Allocation, cleanup and worker contracts stay unchanged.
- Resources shows refresh progress with an accessible busy button while retaining the previous report and queue. Existing error/retry feedback remains available.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Concurrent-read reproduction | 792d038 + tests | failed (expected) | Three regressions reproduced independent probes for simultaneous reads, shared failure and scheduler/API overlap; three existing-behavior checks passed. |
| Targeted regression / formatting | working tree | passed | 44 tests covering resource refresh, scheduler stop/fairness and GPU memory scheduling; Biome passed after replacing the initial assignment-in-expression rejected by lint. Probe/launch doubles are explicit. |
| Browser | working tree | passed | 15 groups with explicit synthetic API/telemetry; held refresh, unchanged capacity/queue, duplicate-button protection, error/retry and mobile themes. Refresh screenshots reviewed in light/dark at 390 px. |
| Real hardware reads | working tree | passed | Isolated actual daemon and authenticated HTTP: 16 simultaneous resource requests shared one production probe; cache reuse and next forced read checked; 12 mixed ledger/resource requests shared one probe after expiry. Transparent counter only; no Runs, leases or experiment containers created. |
| Full pnpm verify | working tree | passed | Format/lint, types, boundaries, Python syntax, tests and builds: 1,875 tests passed (49 scripts + 1,459 Orbit + 367 Web), 53 skipped. Existing oversized presentation and build import warnings remain. |
| Training throughput / benchmark-order effects | working tree | not_run | This change reduces duplicate probes; it does not establish model-training speed or evolution outcomes. |

## Next / open issues
Continue the product audit. Probe results remain snapshots; unrelated external use can change between measurements. Cross-daemon reservation coordination and formal benchmark-order studies remain separate work.
