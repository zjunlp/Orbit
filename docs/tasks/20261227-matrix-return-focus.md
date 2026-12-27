# Resume keyboard navigation at the selected report score
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Keep the current task in reach when returning from trial details to a score matrix.

## Changes
- Use the existing keyboard return handler on linked score cells. Check the original link and the next Tab target after navigating back.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium, synthetic 5,000-Trial report | pre-fix fixture | failed | Tab jumped to navigation after returning from a score link. |
| Chromium at 320 and 1280 px | working tree | passed | Returned to the same score. Tab moved to the next trial. Mouse navigation and an active command palette kept their focus. The test observed no extra reads. |
| Report workspace, comparison and long history | working tree | passed | Verified with synthetic HTTP responses. |

## Next / open issues
Returning to a cell requires the same link to remain available.
