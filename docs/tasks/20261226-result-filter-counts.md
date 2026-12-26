# Count result options within the selected Trials
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep counts aligned with the Trials that appear when a user chooses a result filter.

## Changes
Apply task, search, configuration and sample filters before counting results. Reuse the same result filter for the Trial list and its navigation.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium | before and after | passed | With 636 synthetic Trials, three widths and current and historical reports, matching counts improved from 27 of 48 to 48 of 48. Both builds made five report requests. All 24 additional matrix checks matched. |
| Filter equivalence | working tree | passed | The same Trials appeared in the same order in 3,840 generated cases plus 3,072 independent comparisons. 14 inspection tests and the report workspace browser check passed. |

## Next / open issues
Result categories can overlap. Overall scores continue to describe the report.
