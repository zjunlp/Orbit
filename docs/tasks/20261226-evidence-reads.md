# Read the latest trajectory error and reuse Run queries
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce the time spent loading evidence and exporting schedules for many Runs.

## Changes
Ask for the last trajectory conversion error in event sequence order. Keep error recording and duplicate detection unchanged. Reuse the Store's prepared statements for event lists, event pages and Trial ownership queries. Filters use bound values.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Evidence query | before and after | passed | For 500 synthetic samples with 120 events each, selecting the latest error reduced median time from 190 to 52 ms before statement reuse. An independent comparison matched 28 pages, including shared Runs and errors with reversed timestamps. |
| Schedule export | before and after | passed | For 1,024 synthetic Runs with ten events each in SQLite, median trace generation fell from 137 to 96 ms. All returned fields matched. |
| Statement reuse | working tree | passed | Compared 1,368 reads including filter combinations, rollback and shared Runs. Repeated reads retained the same seven SQL statements. |
| Focused suites | working tree | passed | 308 tests across 16 files covering the Store, scheduling, evidence and recovery. |

## Next / open issues
The measurements cover local reads. They exclude remote transfers and model execution.
