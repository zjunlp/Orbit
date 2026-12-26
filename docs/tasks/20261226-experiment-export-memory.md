# Keep one evaluation's trial details at a time during export
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce memory use when exporting configurations for many evaluations.

## Changes
Build one exported job per detail read, in first-requested order. Use the same task list for the human summary and the rerun body. Preserve the fallback to first-seen tasks for legacy jobs.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite export | before and after | passed | 160 synthetic jobs with 800 trials each. Process peak RSS fell from 301 to 192 MiB. JSON matched byte for byte after fixing the export timestamp. |
| Bench history, service, structured submissions and Agent versions | working tree | passed | 145 tests passed. |

## Next / open issues
The export timestamp now marks the start of reading the selected jobs. The complete output still lives in memory.
