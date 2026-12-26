# Continue evidence queries supplied as JSON
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Follow the printed next-page command without editing the query file.

## Changes
Apply explicit CLI cursor and page size options to file and stdin queries before parsing. Keep the other fields and all unspecified pagination values from JSON.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and Python | before and after | passed | A two-sample tutorial query repeated position 0 with the old CLI. Both input forms now return position 1 and end, matching the SDK. |
| CLI suite | working tree | passed | Extended the existing query scenario to cover page size and continuation. Checked split UTF-8 input and pagination precedence with a client double. |

## Next / open issues
As before, a cursor belongs to a single report revision and selection.
