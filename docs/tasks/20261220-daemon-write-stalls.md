# Daemon write stalls on slow storage
branch: fix/daemon-write-stalls · status: completed · updated: 2026-12-20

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
| `pnpm verify` | 481ee427 | passed | Last run green. `preparation.test.ts` timed out in 3 of 4 earlier `pnpm verify` runs on this branch (0 of 2 on main); it passed 4 of 4 under plain `vitest`/`pnpm test`. Load-sensitive; a link to this change is not ruled out |
| Real Docker dispatch, before/after | 9704014b vs 481ee427 | passed | 96 alpine Runs (64 MB fsync write + 15 s), 24 Docker slots, 8 starting, separate home on the HDD. Release-to-next-lease with queued work: median 7.42 s → 1.41 s, p95 28.6 s → 4.8 s, max 30.4 s → 6.4 s. Two `before` submissions failed in the client script |

## Next / open issues
The home disk has no free-space guard of its own; keep the home on the guarded data disk.
Watch `preparation.test.ts` under full `pnpm verify` load.
