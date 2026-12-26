# Show calibration results on the current evaluation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Distinguish a completed Job from a successful calibration when a score changes on rescore.

## Changes
Display the daemon's existing calibration or policy result and links to affected Trials. Keep the live verdict off saved revisions. Preserve search and filters on return. Distinguish active rescoring from cleanup.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic HTTP responses | before change | failed | A passing example and one with a changed reference score showed identical results. |
| Chromium with synthetic HTTP responses | working tree | passed | From 320 to 1,280 px, the failure linked to the original and updated scores. Covered saved revisions, filtered navigation, policy progress and absent calibration. Both versions made three initial requests. |
| Focused Web checks | working tree | passed | 16 tests, type checking, build and the report workspace browser suite. |

## Next / open issues
Only the first four affected Trials per check have direct links. The full count remains visible.
