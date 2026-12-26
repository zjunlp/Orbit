# Read the publication status without decoding the task plan
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce latency when reading the latest report, including while publication is pending.

## Changes
Read the Job state and check the existing partial index of pending reports. Keep the running, due, open Trial and cached revision checks together. Method comparison still uses the Job already in memory.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Focused tests and independent comparison | working tree | passed | 108 tests and 27 SQLite-backed comparisons including active and cancelled Jobs, pending publication, paging across revisions, deletion and rollback. |
| In-process HTTP | before and after | passed | With 5,000 synthetic prompts of 800 bytes, median response time fell from 31 to 0.47 ms for pending publication and from 63 to 38 ms for a ready report. |

## Next / open issues
Large reports still require parsing and serialization.
