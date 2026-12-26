# Reuse the selected task set while editing an evaluation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep typing responsive when an evaluation selects most of a large task list.

## Changes
Memoize the selected IDs, unavailable choices and tasks with method restrictions together. Reuse the supported set when all supported tasks are selected.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium | before and after | passed | With 100,000 synthetic tasks, entering 34 characters in the name field took 406 to 178 ms with all selected, and 577 to 127 ms with one removed. The page made no extra requests. |
| Selection behavior | working tree | passed | Mobile submission preserved 11,110 selected IDs in order. 480 independent comparisons, 63 component tests and the compatibility, task file and sample plan browser scenarios passed. |

## Next / open issues
Measurements used intercepted HTTP and a production Web build.
