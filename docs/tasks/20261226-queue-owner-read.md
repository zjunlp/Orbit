# Check queue protection without loading the full owner Run
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep capacity protection current without repeatedly decoding the same Run.

## Changes
Reuse the queue protection SQL predicate for a point lookup by owner and node. Read it at each candidate and keep the final Run admission checks.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Queue equivalence | working tree | passed | 1,680 generated combinations, 480 independent SQLite comparisons and transaction rollback checks. All decisions agreed. |
| Scheduler timing | before and after | passed | SQLite WAL with synthetic GPU inventory and leases. Nine interleaved passes on 1,000 queued Runs. With 250 changed files on the owner, median time fell from 427 to 353 ms. Full owner reads after listing fell from 1,000 to one. |
| Focused checks | working tree | passed | 161 tests passed, including cancellation during scheduling. Ten opt-in Docker tests skipped. |

## Next / open issues
This measures scheduler work only. No production throughput or GPU speedup was measured.
