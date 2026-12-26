# Skip batch plans when reading report evidence
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce repeated decoding during scoring and trajectory queries for large batches.

## Changes
For a batched report entry, omit the batch plan from the Trial read. Retain all attempts, scores and reviews so the adopted evidence stays tied to the requested revision.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite and HTTP | before and after | passed | With synthetic data in batches of 256, a 1,000-entry verification query took 142 ms instead of 728 ms. Selecting 1,024 trajectories took 147 ms instead of 639 ms. |
| Evidence and trajectory checks | working tree | passed | 80 evidence and 15 trajectory cases plus 49 independent comparisons covered historical attempts, changed reviews and missing records. |

## Next / open issues
Unbatched entries still read the full Trial.
