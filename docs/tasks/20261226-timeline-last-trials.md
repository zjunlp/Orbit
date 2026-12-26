# Compute the last two Trial release times in one pass
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep large evaluation timelines responsive when Trials finish out of order.

## Changes
Track the latest two release times in milliseconds. Ties count as separate Trials. A single Trial or incomplete timing still has no final interval.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Timeline comparison | before and after | passed | 360 synthetic evaluations and 1,404 independent comparisons matched apart from the snapshot timestamp. Cases included shared Runs, ties, time zone offsets and missing evidence. |
| In-memory jobTimeline | before and after | passed | Median of 11 interleaved calls with unordered synthetic releases. 50,000 Trials in batches of 32 took 166 to 76 ms. 10,000 single-task Runs took 177 to 108 ms. |
| Related checks | working tree | passed | 89 tests in six suites plus type checking and formatting passed. |

## Next / open issues
This measurement excludes loading records from SQLite and transmitting the result.
