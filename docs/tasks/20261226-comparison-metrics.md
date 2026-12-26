# Aggregate and display evaluation comparisons
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce temporary allocations for large comparisons and keep score columns readable in a terminal.

## Changes
Accumulate sums and counts in task order and apply pairing restrictions during traversal. Move token details below the score table, keyed by column.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Metrics | before and after | passed | 4,000 synthetic aggregations and 350 comparisons matched. Median computation time for four columns of 5,000 tasks fell from 76 to 55 ms locally. |
| CLI | before and after | passed | With 250 synthetic tasks and full usage data, the longest score row fell from 131 to 52 characters for two columns and 221 to 66 for three. JSON and values matched. |

## Next / open issues
Long method names and token details can still wrap.
