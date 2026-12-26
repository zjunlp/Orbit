# Reuse method summaries in experiment exports
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid loading complete trials for every evaluation selected by export-config.

## Changes
Use history summaries for evaluations with a frozen task list and no official rule. Reuse the fixed aggregate statement across jobs. Keep full details for official scores and legacy task ordering.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| History, service, structured jobs, Agent versions, calibration and state integrity | working tree | passed | 234 tests and TypeScript passed. |
| SQLite output comparison | before and after | passed | 39 synthetic cases covered mixed methods, official rules, calibration, edits and rollbacks. The run lookup was an explicit test double. |
| Synthetic service timing | before and after | passed | 10000 trials in one ordinary job took 123 ms before, 71 ms with a cold summary and 6 ms after listing. Official and legacy jobs stayed near 111 ms for 20 jobs of 500 trials. |

## Next / open issues
Very small jobs may still cost slightly more on a cold read. The export retains one full output document.
