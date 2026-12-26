# Return to the same row in setup history and keep the chart readable
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make long configuration histories easy to navigate by keyboard, chart or table.

## Changes
Use the existing scroll helpers for the page and table, scoped to the selected setup and filters. Reveal focused links and buttons. Keep each result in the table tab order and skip duplicate chart stops. Space revision labels while preserving the first and last labels, all points and their titles.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium | before and after | passed | With 1,200 synthetic results and the local API, chart and table links returned to the same vertical and horizontal offsets in all six cases across three widths. |
| Keyboard and chart checks | working tree | passed | 413 keyboard moves across seven widths. Checked label spacing and link targets in 490 synthetic chart layouts and 99 independent layouts including missing scores. |

## Next / open issues
A wide table keeps its horizontal position independently of the page.
