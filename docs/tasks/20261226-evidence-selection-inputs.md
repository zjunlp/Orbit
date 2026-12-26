# Preserve explicit sample selection in queries and exports
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep the revision and sample IDs selected by the caller.

## Changes
Reject CLI filter options that would be ignored with a JSON query. Preserve pagination and JSON output. Prevent SDK task names from being split or trimmed when passed to the line-based export interface.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local integration | working tree | passed | Read a two-sample CPU Docker evaluation with CLI and SDK pagination. Exported one and both tasks with exact IDs. Five unrepresentable selections produced no output. |
| Input comparisons | working tree | passed | 78 mixed CLI cases with a transport double. Python and JavaScript whitespace handling matched across Unicode code points. Existing CLI and 91 SDK tests passed. |

## Next / open issues
The export encoding check added about 8 ms per 10,000 task names in a synthetic measurement. It makes no additional CLI call.
