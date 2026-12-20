# I/O pressure confirmation and split admission
branch: feat/rsi-scheduling-p1 · status: completed · updated: 2026-12-19

## Goal
Avoid repeated cuts for transient I/O and admit certified local grading when the shared inference budget is exhausted.

## Changes
- Add opt-in admission v4 with independent I/O and split-limit switches. Preserve immediate protection for severe pressure and retain prior versions.
- Count both budgets from active leases. Certify only pinned, independent local SWE grading. Use the same gates for placement, queue demand, dispatch and projections.
- Require observed use and confirmation for joint growth. Keep separate evidence, cooldowns and rollback, with diagnostics in resource snapshots, CLI and Web.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Focused tests | f5cc6977 + changes | passed | 215 tests across control, pressure, scheduling, placement, grading and planning using SQLite and synthetic fixtures |
| pnpm verify | f5cc6977 + changes | passed | 2,116 tests passed, 59 skipped. Both builds completed and the packaged CLI version check passed |
| Live Docker and inference | f5cc6977 + changes | not_run | Offline work only, no shared service changes |

## Next / open issues
Validate the shared queue sampling interval and feedback under isolated real load. A per-node Run budget cannot measure endpoint request concurrency.
