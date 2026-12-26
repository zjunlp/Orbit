# Show recorded evaluation failure categories while waiting and inspecting a Job
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reveal why a Trial was invalid without requiring another request for the report.

## Changes
Reuse report evaluation formatting in the wait diagnostic and Trial table. Keep the original exit status, issue selection and JSON.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local CLI and SQLite with synthetic verdicts | before and after | passed | Confirmed that the judge_unavailable category is visible for wait and show. Each command made one HTTP request. Compared JSON, report text and exit status on Jobs with 3 and 31 Trials. |
| Evaluation formatting | working tree | passed | Checked all 15 categories, uncategorized results and missing outcomes. Existing CLI, history, structured output and automatic retry checks passed. |

## Next / open issues
The table can widen to fit a category. Results without a recorded category retain the original label.
