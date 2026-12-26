# Keep task imports and search results aligned with the visible step
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Prevent an old file from affecting a new task selection and keep later steps responsive after a search.

## Changes
Discard the previous file selection when switching entry modes. Filter the task list only while it is on screen. Keep the search text, page and selected IDs when going back.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with a simulated API | working tree | passed | Switching modes cleared the removed file. Returning to search on a narrow screen retained the query, page and deselection. The submitted 11,110 IDs matched in order. |
| Production Web build with synthetic tasks | before and after | passed | With 50,000 tasks, median input processing on the name step fell from 13.7 to 2.5 ms. With 100,000 tasks it fell from 32.2 to 7.9 ms. |
| Focused Web tests | working tree | passed | 47 existing tests, type check and build passed. |

## Next / open issues
Searching while the task list is visible still scans the full list.
