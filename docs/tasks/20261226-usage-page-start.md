# Return to the first visible task after paging resource usage
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep users oriented when the next page of resource measurements replaces tall cards.

## Changes
Move focus and scroll to the stable list status on explicit page changes. Leave search and background updates alone.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium | working tree | passed | 17 synthetic tasks with real usage summaries. At widths 320, 390 and 1,280 the first row moved from above the viewport to 173, 175 and 108 pixels from the top. Keyboard navigation through four pages and back made no new requests. |
| Resource usage | working tree | passed | Existing usage browser suite, Web types, formatting and build passed. |

## Next / open issues
The scroll target is the list status just above the first task.
