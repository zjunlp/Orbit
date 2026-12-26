# Trim the final response when waiting for an evaluation in a terminal
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid loading every repeated batch plan and review to print the final Job ID and state.

## Changes
Use the existing table hint for text waits and submissions with --wait. Check all required Runs, cleanup and leases as before. Keep full JSON, ordinary SDK polling and calibration detail.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and HTTP | before and after | passed | A synthetic SQLite Job with 1,024 Trials in batches of 256 returned 751,981 bytes instead of 44,740,949 at completion. Median time fell from 2,956 to 843 ms and peak RSS from 452 to 139 MiB. Terminal text and JSON matched. |
| Wait compatibility | working tree | passed | 535 comparisons covered old and new clients, cancellation, retries and pending cleanup. Focused tests passed in both trees. |

## Next / open issues
Older daemons may return full detail.
