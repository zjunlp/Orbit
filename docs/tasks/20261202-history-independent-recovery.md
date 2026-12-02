# Recover calibration and cancellation regardless of history size
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Keep older calibration budgets, timers, completion and cancellation effective after daemon restart.

## Changes
- Select all retained calibration/cancelled jobs in the existing store instead of applying the recent-job display limit.
- Reuse the current recovery, timer and trial lifecycle; ordinary job recovery still uses open trials.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Reproduction | `2906731` + regression tests | passed | Four cases fail with 10,001 newer metadata-only jobs: expired budget, timer, ordinary calibration completion and unlinked cancelled solve |
| Regression tests | working tree | passed | 33 policy-calibration tests; explicit model/adapter/Run fakes, real store/lifecycle and controlled clock |
| `pnpm verify` | working tree | passed | 2,096 tests (49 scripts + 1,645 Orbit + 402 Web), 54 skipped; format, lint, types, boundaries and builds passed |
| Real Docker restart | working tree | passed | Isolated CPU tutorial: four real solve/verify Runs, offline metadata fixtures representing a pending rescore behind 10,001 newer Jobs, then two real rescore Runs; saved solve IDs/scores retained, second restart created no more Runs, six containers removed and leases released |
| Real policy inference | working tree | not_run | Policy budget/cancellation cases use explicit synthetic fixtures; real Docker check covers ordinary calibration recovery |

## Next / open issues
Catalog and configuration evidence still use their existing recent-history limits; this change covers restart recovery.
