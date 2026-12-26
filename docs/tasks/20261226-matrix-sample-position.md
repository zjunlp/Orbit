# Show the first Trial when opening a matrix cell
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let users open all repeated Trials from a matrix and return to the same row.

## Changes
Focus the existing Trial list on normal navigation and reuse the saved offset when changing between list and matrix views. Search edits keep their position.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium | before and after | passed | With 60 tasks and 10 Trials per task, opening the 39th row with usage expanded showed no Trials at three widths. All three widths now show the first Trial and return to the original matrix row. |
| Scroll behavior | working tree | passed | 2,592 synthetic four-step navigation sequences kept Runs and Jobs behavior. The 5,000-sample browser case, 22 unit tests, types and build passed. |

## Next / open issues
The saved position is an offset and can shift if the list changes while away.
