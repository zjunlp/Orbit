# Finish synthetic calibration recovery before closing SQLite
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep interrupted-submission tests deterministic when the scheduler wakes during cancellation.

## Changes
Use an explicit synthetic resource probe, finish the interrupted submit and wait for RunService shutdown before closing storage. Check pending cleanup and unrelated leases separately.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Controlled delay | original fixture | failed | A delayed synthetic cleanup exposed a scheduler probe failure and late database access before the change. |
| Focused recovery | working tree | passed | 63 tests passed across calibration and atomic creation, with the recovery cases repeated in three processes and no late errors. |

## Next / open issues
Recovery uses synthetic resources. No changes to production cancellation or scheduling behavior.
