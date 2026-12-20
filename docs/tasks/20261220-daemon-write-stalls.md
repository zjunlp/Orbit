# Daemon write stalls on slow storage
branch: fix/daemon-write-stalls · status: in_progress · updated: 2026-12-20

## Goal
Keep dispatch moving when the state database sits on a busy rotational disk. A long multi-chain
benchmark showed minute-long gaps with queued work and free capacity; each synchronous commit
waited for an fsync while resource samples dominated the writes.

## Changes
- Store: WAL with `synchronous=NORMAL`.
- Resource history: one transaction per window for all active Runs; a failed batch is logged and
  sampling continues.
- Cleanup retries run beside scheduling passes (one round at a time) instead of inside each tick.
- `docker inspect` retries a timeout up to three attempts within the phase deadline; other
  failures are unchanged.
- Sampling guide: batching and a longer window for long, busy experiments.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Focused tests (inspect, sampling, fairness, integrity, stop, cleanup, timeout, image deadline) | fbde0268 | passed | 150 tests; Docker CLI and cleanup slowness are explicit test doubles |
| `pnpm verify` | fbde0268 | not_run | pending |
| Real Docker dispatch check | fbde0268 | not_run | pending |

## Next / open issues
The home disk has no free-space guard of its own; keep the home on the guarded data disk.
