# Static chain quotas and measured RSI progress
branch: feat/online-lpt-caas · status: completed · updated: 2026-12-17

## Goal
Keep a fixed fraction of local capacity per declared chain and deliver measured proposal timing from the four supported method loops.

## Changes
- Enforce the [static split](../guides/feedback-scheduling.md) at preflight and dispatch. Reuse active leases, preserve global gates and publish per-chain usage through the resource contract.
- Add [opt-in framework hints](../guides/rsi-evaluation.md#measured-progress-for-concurrent-chains). The SDK freezes the first measurement for each proposal and the hint for each batch under the caller's work root.
- Companion hooks are in HarnessGrad `9ab36b5` and FlashRSI `f8110f4`. Neither dependency is needed for the default queue.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | branch | passed | Format, types, boundaries, default tests and builds. |
| Scheduling and resource tests | branch | passed | 85 checks with synthetic telemetry, plus eight opt-in cases with real daemon processes, including Docker and native cleanup. |
| SDK and plugin tests | branch | passed | 142 offline checks with explicit doubles. |
| Framework timing and restart checks | companion branches | passed | Real method loops with scripted model outputs and an in-memory client. DGM/OPRO sibling reuse, RRSI progress, GEPA conditional expansion, replay and delivery loss. |
| Private offline Docker control | branch and companion branches | passed | Two pairs of concurrent chains on synthetic word-copy tasks with scripted improvements, real solve and verify, equal paired hints, no overlapping leases within a single-slot share, cleanup confirmed for all 24 Runs. |
| Wider framework checks | companion branches | failed | One HarnessGrad boundary, four FlashRSI Modular RSI and seven Harbor artifact failures reproduced on their original revisions. |
| Full benchmark workloads | branch | not_run | No real model or production benchmark calls. |

## Next / open issues
Use separate work roots for independent chains and new releases. For each target workload check the largest single request against the share and supply comparable history if duration estimates are required.
