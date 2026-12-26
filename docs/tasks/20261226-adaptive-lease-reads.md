# Reduce Run reads during adaptive scheduling with an empty queue
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid loading complete Run histories for idle detection and unnecessary probe candidates.

## Changes
Use existing admission fields to count active Docker and inference Runs. During recovery stop at the first eligible probe Run. Keep the fresh lease read and post-await checks.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite scheduler comparisons | before and after | passed | 35 scenarios per source snapshot with reopened databases, mixed leases, placement, cancellation, recovery and changing probe candidates. No external hardware. |
| Scheduling tests | working tree | passed | Six suites on each snapshot. The integrated tree passed 236 checks and the isolated build passed 235. |

## Next / open issues
Only adaptive admission uses this path. No production throughput measurement.
