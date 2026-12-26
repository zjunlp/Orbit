# Create a batch of Trials under one SQLite savepoint
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce the overhead of writing a large new evaluation.

## Changes
Use the existing Trial writer in create mode under one savepoint inside Job submission. Keep single Trial writes unchanged. Exercise rollback by failing the second insertion with a temporary SQLite trigger.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local WAL database | before and after | passed | Real submission with synthetic task metadata and dispatch paused. Median of five interleaved measurements fell from 331 to 137 ms at 10,000 Trials and from 1,050 to 427 ms at 30,000. Excludes CLI startup and task execution. |
| Integrity and rollback | working tree | passed | 10 focused tests and 24 independent SQLite comparisons covered duplicate IDs, failures, outer rollback and shared Run references. No partial batch or callbacks remained after rollback. |

## Next / open issues
The cost of executing Trials is unchanged.
