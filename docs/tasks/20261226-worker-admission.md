# Match a worker's leases once per admission decision
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce time spent checking a queue against connected workers.

## Changes
Preflight and scheduling use the same check. Count unreported starts and collect active leases in one pass over local mirrors. Reuse the reported leases if there are no additions. The next decision still sees fresh worker and lease information.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Scheduler and SQLite | before and after | passed | With four simulated workers holding 64 CPU leases each and 2,000 queued Runs, medians across two trials fell from 468–482 to 278–318 ms with no local mirrors and from 444–446 to 353–400 ms with fully reported mirrors. |
| Admission and allocation | working tree | passed | Independent comparison matched 9,216 inputs, including 760 eligible decisions that exercised allocation. Existing cluster and scheduling suites passed 155 checks. |

## Next / open issues
Live SSH placement and GPU throughput were not measured.
