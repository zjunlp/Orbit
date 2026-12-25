# Submission integrity, restart recovery and comparable evaluation results
branch: fix/review-integrity · status: completed · updated: 2026-12-25

## Goal

Resolve the ten review findings against `1e118bc8` while preserving in-flight work and historical evidence.

## Changes

- Reserve new IDs and directories exclusively. Keep worker IDs stable, retry local collisions and protect committed data from listener errors. Delete Job and Run records in one transaction before removing files and checkpoint images. Bind acknowledged SDK tickets to the original Job.
- Retry failed inspections separately, retain container deadlines and keep unconfirmed dispatches open across worker removal and restart.
- Match the contributing samples per metric in comparisons and configuration history. Pin mount targets by resolved content and include executable bits in candidate digests in both languages.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `VITEST_MAX_WORKERS=6 pnpm verify` | 1e118bc8 + fixes | passed | 2,345 passed, 61 skipped. Format, lint, types, module boundaries and both builds passed. |
| Python SDKs | same | passed | Evaluation 84 passed. Embodied 210 passed, 1 skipped. |
| Regression cases | same | passed | Forced collisions, SQLite abort and reopen, cleanup failures, simulated Docker and worker faults, sparse metrics, permission and symlink changes |
| CPU Docker | same | passed | Four creation and remote cleanup tests using private daemons. Checked read-only mounts and execution of staged code separately. |
| Offline RSI control | same | passed | Seven real Runs, independent grading, cancellation and cleanup. Reconnected a ticket, deleted the fixture Job and verified stale operations could not recreate it. |
| Deployment, multi-host SSH, GPU and paid models | same | not_run | Kept live workloads isolated. Remote integration used two daemons on the same host. |

## Next / open issues

Drain prior candidate workloads before upgrading the daemon. Review permissions and regenerate legacy source digests with the matching SDK for new evaluations.
