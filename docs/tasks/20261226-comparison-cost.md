# Large evaluation comparisons
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep comparing results, switching baselines and filtering regressions interactive on large task sets.

## Changes
Group Trials by task once per method for validity counts. Index paired IDs once per metric when changing the baseline or filtering. Keep the distinction between missing and empty pairing data.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Comparison output | before and after | passed | JSON and CLI output matched on sparse, invalid, unknown and incomplete synthetic data. Median comparison time for 5,000 tasks and 19,090 Trials fell from 912 to 51 ms, excluding I/O. |
| Chromium | before and after | passed | With 5,000 synthetic tasks, four columns and 50 visible regressions, median time from baseline selection through two frames fell from 1,289 to 47 ms over three changes. |

## Next / open issues
Initial loading and network time were outside these measurements.
