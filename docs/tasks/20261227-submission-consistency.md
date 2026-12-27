# Keep frozen tasks and submission receipts consistent
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Reject ambiguous task inputs and prevent a conflicting request ID from opening an unrelated evaluation.

## Changes
- Reject duplicate explicit task IDs before checking the set against an attached task file. Preserve file order.
- Return HTTP 409 for calibration and regular submission conflicts. Retain conflicts on the recovery link and recognize the prior calibration error.
- Keep an in-flight POST across navigation in the same tab. A lookup while it is pending cannot confirm the submitted inputs on its own.
- Normalize recovery UUIDs to match the daemon, preserve Job ID case and recognize earlier catalog URLs. Skip unrelated catalog polling during recovery.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Submission and task-file API tests | working tree | passed | Preflight and submission reject duplicates without creating a Job. Matching inputs in a different order retain the file order. |
| Chromium with synthetic API | working tree | passed | Checked pending POSTs, two drafts, Back, 409 and legacy 400 conflicts, uppercase UUID links, unavailable tab storage and retries using the original request. |

## Next / open issues
A document reload discards in-memory requests. Recovery uses the URL and available tab storage.
