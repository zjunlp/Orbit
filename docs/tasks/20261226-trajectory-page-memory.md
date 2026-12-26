# Keep raw trajectory copies only for shared Runs within an evidence page
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce daemon memory while serving batches of inline evidence.

## Changes
Use the cached Trial ownership information to retain raw trajectories only for Runs shared by multiple Trials. Keep pin selection, page scope and returned evidence unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local SQLite and synthetic ATIF files | before and after | passed | For 80 distinct 768 KiB inputs, median process peak RSS fell from 271 to 237 MiB. Nineteen pairs of paged responses were byte-identical. |
| CLI, SDK and API | working tree | passed | Matched the response and number of reads for shared and separate Runs. Verified current and retained versions, partial selections and missing evidence. 84 focused tests passed. |

## Next / open issues
This reduces retained memory. The cost of reading each file and assembling the final response remains.
