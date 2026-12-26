# Keep the review position across Trial and timing pages
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Return from a Trial to its current results page and start each timing page at its first Run.

## Changes
- The breadcrumb, report link and adjacent Trial links share the same filtered position.
  Matrix pages count tasks. Missing or filtered-out Trials keep the original page.
- Previous and Next in Timing focus the timing section and reveal the first row.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Direct links and refresh | before fix | failed | Trial 4,500 of 5,000 returned to page 1. After an earlier Trial left the filter, item 50 still returned to page 2. |
| Timing | before fix | failed | After Next, the first visible Run was 88 at 1280 px and 94 at 320 px. |
| Long history in Chromium | working tree | passed | Isolated Vite with synthetic data. Live and pinned links returned to page 90. Covered refresh, matrix, excluded Trials and keyboard paging. Both widths showed Run 51 after Next and Run 1 after Previous. |
| Targeted Web checks | working tree | passed | Typecheck, Biome and 41 tests across five suites. |

## Next / open issues
Links reflect the last loaded results. Live evaluations can change again before the list loads.
No live daemon or workload was used.
