# Reuse group statistics when navigating Runs
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep cursor moves responsive without freezing live durations.

## Changes
Compute time bounds and group statistics when the group's Run list changes. Scan for the time range without expanding timestamps into function arguments. Continue displaying active elapsed time from the current clock.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium with synthetic Run events | before and after | passed | Across 20 groups of 1,000 Runs the median keypress cost fell from 43 to 7.6 ms for sweeps and 15 to 10.2 ms for evaluations. Duration, GPU totals and sparse parameter counts followed updates. |
| Static rendering | before and after | passed | 400 cases per row type matched. Both row types also rendered 150,000 entries without an argument limit error. |
| Runs workspace | working tree | passed | Chromium with simulated requests and the live private daemon covered navigation, selection and cleanup notices. The live test used only its own manual Runs. |

## Next / open issues
New Run arrays trigger a fresh calculation.
