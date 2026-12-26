# Find a Trial from a CLI report by its Trial or Run ID
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Locate a result in the evaluation detail view by pasting an identifier from the report.

## Changes
Match exact Trial, Solve and Verify IDs on the displayed rows. Keep case-insensitive task substrings, method and seed filters, pagination and the selected report revision.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Installed CLI and Chromium | before and after | passed | Local API and synthetic SQLite report. 48 of 48 identifiers found at two screen widths across current and published results, up from zero. No additional evaluation request. |
| Shared solves | working tree | passed | 105 rows and two scoring versions. Checked a missing original Trial, method and seed filters, page boundaries and return navigation. Web build, types and 414 tests passed. |

## Next / open issues
ID searches apply to the selected revision. A shared Solve can match multiple Trials.
