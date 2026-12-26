# Page Run keys before reading documents
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep long Run documents out of the sort for state and group filters.

## Changes
Select the ordered page of row keys first, then fetch the matching Runs and sync status in the same SQLite statement. Preserve the creation time and ID order.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Store and service checks | working tree | passed | 67 existing tests and 755 independent comparisons including cursor ties and sync status. |
| CLI listing | before and after | passed | On a synthetic queue of 10000 Runs, median list time fell from 40.4 to 16.2 ms with a real HTTP handler and in-process transport. |
| Web pagination | before and after | passed | Identical responses across five pages of 4200 short synthetic Runs. Sequential insertion took 157 to 164 ms for all pages and 41 to 38 ms for the first. |

## Next / open issues
Fetching every page of short unfiltered Runs can be slightly slower.
