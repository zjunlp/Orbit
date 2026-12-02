# Correct per-card GPU measurements and resource feedback
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Help users size GPU experiments from correctly scoped measurements, with distinct total and per-card peaks, shared-reservation advice and a usable evaluation-page view.

## Changes
- Reproduced the current production advice treating a synthetic two-card total as a per-card requirement; shared reservations receive no advice.
- Existing Run sampling now retains total and busiest-card peaks independently, with unique process attribution by GPU UUID. Missing/invalid telemetry stays unknown and peaks survive restart. Old single-card records can provide per-card evidence; multi-card totals cannot.
- Shared reservations and physical card-size advice use the busiest-card peak plus the existing margin/steps. GPU services, including unsampled attempts, prevent misleading main-role recommendations. No automatic sharing, budget reduction or resource-file mutation.
- CLI, Run/Trial views and a new lazy Evaluation usage panel distinguish totals, card peaks, reservations and evidence coverage. Search/paging, keyboard access, exact CLI copy, refresh/retry and mobile themes are implemented.
- Updated architecture, guide and canonical benchmark skill without adding a ledger, state machine or execution path.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Baseline reproduction | c7fc99d | passed | Production usageRow on an explicit synthetic two-card Run incorrectly raises physical card size from the total, and omits the shared budget. Initial disposable fixture was incomplete; corrected before reproduction. |
| Focused tests | working tree | passed | 50 tests, including synthetic multi-card/process accounting, unknown readings, restart, historical evidence, service scope, CLI and benchmark regressions. |
| Real GPU measurement | working tree | passed | Two task-owned real CUDA containers on one shared card: nonzero measured per-card peaks equal each single-card total, daemon restart, natural successful exit, cleanup done, leases released and containers absent. No kernels/model; no unrelated workloads changed. |
| Browser workflow | working tree | passed | Real Chromium, explicit synthetic API/Run records and production advice. Five check groups cover on-demand reads, keyboard, copy, unknown evidence, paging/search, refresh recovery, empty state and both mobile themes. Visual review passed. A repeat check caught a literal pluralization expression; corrected and rerun successfully. |
| Full pnpm verify | working tree | passed | Final run: format, lint, types, boundaries, 1749 tests passed / 44 conditionally skipped, build. Repeated after the browser fix and unsampled-service guard. |
| Canonical skill validation | working tree | passed | orbit-bench skill validator passed. |
| Final diff review | working tree | passed | Complete staged diff reviewed: contracts, measurement scope, compatibility, recommendations, UI, fixtures and validation limits. |

## Next / open issues
Real multi-card workloads and per-role service peak measurement remain unverified/unimplemented respectively; synthetic multi-card accounting is covered. This iteration is complete; queue fairness and broader product review continue separately.
