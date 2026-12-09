# Reconcile recovered cleanup failures in completed evaluations
branch: fix/bench-cleanup-recovery · status: completed · updated: 2026-12-09

## Goal
Keep completed benchmark results deliverable after a child Run recovers from a transient cleanup failure.

## Changes
- Reconcile failed as well as pending Trial cleanup from current and historical child Runs, on Run events and daemon startup.
- Preserve scores, evaluation validity, historical outcomes and the existing cleanup barrier. Failed children remain failed until their cleanup is confirmed.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression | working tree | passed | Real store with explicit Run fixtures covers startup, live cleanup events, outstanding historical children, unchanged score/history and idempotence |
| Initial focused invocation | working tree | failed | Sandboxed parallel adapter subprocess checks produced invalid output; full verification below passed with bounded workers and permitted local subprocesses |
| Full verification | working tree | passed | `VITEST_MAX_WORKERS=1 PYTHONPATH=/tmp/orbit-rsi-python-deps pnpm verify`: format, types, boundaries, 1,738 tests, 46 conditional skips and build |
| Retained real evaluation recovery | working tree | passed | Restarted the task-owned daemon after actual child cleanup and lease release; reconciled a stale failed Trial outcome to done without new trial execution or changing its score. Existing support processes survived restart |

## Next / open issues
Framework controller restart and checkpoint association are separate from cleanup-state reconciliation.
