# Resolve selected Runs to their Jobs once per move
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid loading one large Job for every selected Run and every Trial sharing a solve.

## Changes
Read the Job ID of the first matching Trial in the existing order. Reuse the Job map during selection and collect the complete Run set and update folders as before.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite and RunService | before and after | passed | With 128 selected Runs out of 512 in one synthetic Job, median move time fell from 319 to 54 ms. For 64 shared solves covering 1,024 Trials it fell from 315 to 28 ms. |
| Regression and rollback | working tree | passed | 135 tests and eight independent comparisons, including old verifiers, ordinary Runs, ordering, errors and an interrupted write with no partial changes or notifications. |

## Next / open issues
Single selections showed no consistent gain. Moving a Job still visits all its Trials.
