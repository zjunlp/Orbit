# Keep comparison links and filters consistent
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Inspect a changed value and return to the comparison without reselecting the displayed metric. Keep the task list visible after removing a comparison column.

## Changes
Pass the displayed metric through matrix values, column headings, rankings and the return link. Apply a change filter only while both columns exist. Preserve the URL so the choice is available when comparing again.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic HTTP data | before and after | passed | At 320 and 1,280 px a seven-second regression stayed on latency in both directions. Both versions used six GETs. Removing either column restored both tasks instead of hiding them. |
| Independent comparison | working tree | passed | Checked 256 links and 240 filter combinations including older response shapes and a single Job with multiple methods. |
| Web | working tree | passed | Type checking, build and the browser evaluation comparison suite. |

## Next / open issues
The return action compares current results, including when opened from an older report.
