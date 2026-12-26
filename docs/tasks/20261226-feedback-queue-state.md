# Read queue state directly during feedback ranking
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce the cost of ranking queued Runs under an optional scheduling policy.

## Changes
Use the stored queue state when ranking candidates after asynchronous checks. Retain the full Run read and all protections at admission.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Scheduler pass | before and after | passed | Median time fell from 600 to 432 ms over five interleaved passes with 1,000 queued Runs in a local WAL database. CPU telemetry, local preflight and launch used explicit doubles. Placement, leases and all waiting reasons matched. |
| Policy checks | working tree | passed | 143 focused tests and 384 independent comparisons passed across four policies, including cancellation and placement changes while awaiting a decision. |

## Next / open issues
The default scheduler skips feedback ranking.
