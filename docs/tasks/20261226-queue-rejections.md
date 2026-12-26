# Skip repeated full reads of unchanged local queue rejections
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce the cost of revisiting a long queue when capacity remains unavailable.

## Changes
Reuse a negative allocation result for an unchanged local wait if it cannot claim capacity. Check the current protection owner before skipping. A new lease still requires the normal live reads.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Scheduler tests | working tree | passed | 109 tests including a manual hold mid-pass and recovery from external CPU saturation. |
| Paired SQLite runs | working tree | passed | 576 pairs of passes agreed on 13,824 Run records and 131 simulated launches. |
| Synthetic CPU queue | working tree | passed | With 5,000 queued and 20,000 historical Runs, the 11-pass median fell from 492 to 264 ms with an active lease and from 398 to 194 ms under external load. Full Run lookups fell from 5,000 to one. |

## Next / open issues
These timings cover repeated denials with synthetic resources. The first pass still persists changed reasons.
