# Show the first search result and clear the previous Run cursor
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Bring the top match into view even when search starts at the end of the list.

## Changes
Scroll the results to the top when the search input changes. Clear the active keyboard row while preserving the selection and group expansion. Cursor movement starts from a visible row.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic Runs | before and after | passed | Checked both list modes at 320, 390 and 1280 px. With 160 rows, searching on page two returned to the first result. The previous row no longer reacted to Enter or X. |
| Navigation | working tree | passed | Verified keyboard movement, selection and scroll restoration after visiting a Run. The existing Runs browser suite passed on both snapshots. |

## Next / open issues
Only editing the search input clears the cursor. Background updates keep existing behavior.
