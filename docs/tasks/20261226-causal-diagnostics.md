# Compute historical forecast errors from observations as they become known
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep offline error analysis interactive on long experiment histories.

## Changes
Order labeled observations by issue time and separately by completion time. Accumulate only labels known strictly before each decision. Keep integer totals for means and sorted values for medians. Online predictions and scheduling decisions are unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Synthetic histories | before and after | passed | 2,000 differential comparisons. At 5,000 batches, median analysis went from 3,827 to 13 ms and mean analysis from 4,842 to 7 ms. |
| Prediction checks | working tree | passed | 17 existing tests. Independent review compared 7,816 cases including ties, unknown labels and return types, plus 15,970 integer rounding cases. |

## Next / open issues
Sorted insertion for medians can still take linear time per observation.
