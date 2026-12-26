# Reuse Trial Run links while moving Jobs and waiting on rescoring
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep large batch plans and reviews out of folder moves and pending completion checks.

## Changes
Use the same Trial projection as the timeline to collect all current and previous Run IDs. Keep cleanup failures visible while a Trial remains open. Load the full Job detail for completion. Deletion retains the original reads.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI moves | before and after | passed | 1,024 synthetic SQLite Trials in batches of 256. Median time fell from 1,326 to 689 ms over eight moves per version. All Run IDs and unchanged Trial documents were checked. |
| Independent move comparison | working tree | passed | 720 Trials and 1,714 Runs across six Jobs. Preserved ordering, shared solves and earlier attempts. Three failed moves left all records and events unchanged. |
| Completion checks | before and after | passed | 120 SQLite cases covered retained Runs, missing references, cleanup failures and ready details. Pending reads fell from 806 to 98 ms for a synthetic 1,024 Trial rescore. |

## Next / open issues
The last read still returns all evidence, including the current batch and review.
