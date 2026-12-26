# Avoid duplicate task sets during evaluation checks
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce the time spent on Continue and Check configuration with large task selections.

## Changes
Build a membership set for file validation only when there is a task file. Skip membership lookups for tasks that have no method restriction.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium | before and after | passed | With 100,000 tasks in a synthetic HTTP response, median synchronous handling over 11 clicks fell from 82.5 to 71.3 ms on Continue and 171.7 to 143.1 ms on Check configuration for an imported file. |
| Behavior | working tree | passed | 4,608 generated inputs produced identical selections or errors. 63 component tests and three browser scenarios passed. |

## Next / open issues
Submitting the selection still includes all selected IDs in the original order.
