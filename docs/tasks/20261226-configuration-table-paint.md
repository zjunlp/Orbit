# Limit repainting when searching long setup histories
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep the browser from repainting a long results table as the search text changes.

## Changes
Apply paint containment to the configuration results table. Keep the rows, horizontal scrolling and keyboard links in the document.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium | before and after | passed | With 1,200 synthetic results, typing nine characters took a median of 1,263 to 494 ms at 390 px and 855 to 166 ms at 1,280 px. No additional requests. |
| Focus and scrolling | working tree | passed | 90 keyboard targets across three widths, with matching dimensions, horizontal scrolling and links. Checked the first, middle and last results against a local API. |

## Next / open issues
Native focus scrolling can still place a button edge just outside the scroll area as before.
