# Read all selected Job groups together when exporting a schedule
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid paging through the Run history separately for each Job.

## Changes
Allow the internal list query to filter multiple groups using a single bound array. Keep the single group query and the existing cursor. Retain only the associated Job ID, benchmark and workload for the projection. Preserve the scan limit before filtering by time.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Worker exports and synthetic SQLite records | before and after | passed | 3,072 Trials and 18,000 other Runs. Across 128 Jobs, median time fell from 5,530 to 823 ms. For one Job with 20,000 Trials it was 2,435 and 2,429 ms. Outputs were byte-identical. |
| Timeline, pagination and ownership | working tree | passed | 34 focused tests. Independent checks included 100,000 Runs, shared timestamps, group names, concurrent inserts and remote records. |
| Recorded CPU tutorial | working tree | passed | Compared 14 exports including the one millisecond interval just before release. |

## Next / open issues
The internal group array does not change the API filter. Each matching Run is still read before applying the time window.
