# Identify the tasks used for each comparison difference
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Explain why a difference can be reported even when no task is shared by every method.

## Changes
Append the task count to a difference when it differs from the common task count. Clarify the two averages in the table legend. Keep scores, intervals and JSON unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local CLI and HTTP | working tree | passed | Four synthetic comparison matrices, including two methods with disjoint valid tasks against a common baseline. JSON matched byte for byte and each invocation made one request. |
| Comparison formatting | working tree | passed | 1,024 eligibility combinations with 338 additional counts. Independently checked primary and secondary metrics. |

## Next / open issues
The existing report still determines task eligibility.
