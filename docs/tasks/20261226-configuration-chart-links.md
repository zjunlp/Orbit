# Open setup chart results without reloading the application
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep the report revision and return position when opening an evaluation from the chart.

## Changes
Use the table link component for chart points. Let the router resolve SVG links against the page base URL and handle ordinary internal clicks. Preserve native modified clicks, downloads and explicit targets.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium and local HTTP | before and after | passed | With synthetic reports at 390 and 1,280 px, opening a point and returning used zero document requests instead of two and four API requests instead of eight. Median return time fell from 380 to 35 ms. |
| Independent navigation | working tree | passed | Compared keyboard, chart and table navigation across three widths. Confirmed exact scroll positions and native behavior for modified clicks and external links. |

## Next / open issues
The table continues to provide keyboard navigation to every result.
