# Require measured need before rounding resource increases
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Avoid raising sufficient CPU, RAM, GPU-memory and timeout requests merely to reach the next
preferred size. Keep headroom, true increases and OOM/timeout recovery advice.

## Changes
- Compare measured need with the request before rounding a justified increase.
- Keep existing reduction evidence and service/batch safeguards.
- Explain the advice in benchmark guidance and verify its existing CLI/Web presentation.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production reproduction | `b7b5134` | passed | Synthetic low-use input produces unjustified increases in all five fields; prior bounded Docker evidence also shows unnecessary CPU/timeout increases |
| Regression reproduction | `b7b5134` | passed | Five new assertions failed as expected; three existing-behavior controls passed |
| Focused tests | final working tree | passed | 81 checks cover adequate small/uneven budgets, real headroom thresholds, OOM/timeout exceptions, full elapsed precision and previous evidence/scope guards |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,015 tests (49 scripts + 1,570 Orbit + 396 Web), 54 conditional skips and production builds |
| Retained real Docker measurements | final working tree | passed | Actual isolated daemon and packaged CLI agree on recomputed prior CPU Docker evidence: sufficient fractional CPU/short timeout retained, valid RAM reduction preserved. No new Runs/Jobs; active lease ledger empty |
| Chromium resource review | final working tree | passed | Seven explicit API/Run fixture workflows, including adequate small budgets, provenance, retry, search, empty state and mobile themes. Screenshot reviewed; no writes or page errors |
| New Docker/GPU/model execution | working tree | not_run | Reused the task's completed real CPU Docker measurements. GPU advice checked with explicit measurements; allocator and telemetry acquisition unchanged |

## Next / open issues
Continue with benchmark preparation recovery and Web usability.
Per-role attribution of combined service CPU/RAM usage remains a separate review item.
