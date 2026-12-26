# Keep the selected column when returning to an evaluation matrix
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Return from inspecting a trial without having to find the method again.

## Changes
Save the horizontal offset for each comparison or evaluation query, including zero. Restore it independently of vertical page scroll.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | working tree | passed | Synthetic API, 14 methods and 72 tasks at four viewport widths. History navigation restored independent offsets without additional requests. |
| Web checks | working tree | passed | 414 unit tests and four browser suites. |

## Next / open issues
The saved position is a pixel offset. Resizing or reordering columns can change the visible method.
