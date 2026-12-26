# Keep setup history responsive while filtering the configuration names
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid rebuilding a long result table when typing in the search field.

## Changes
Pass the selected configuration and the four detail filters to a memoized detail view. Keep selection and search in the URL. Refresh the view when results or detail filters change.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium and local HTTP | before and after | passed | Synthetic history with 1,200 results and a second configuration. Typing nine characters took a median of 3,715 and 700 ms across three runs. No additional requests were sent. |
| Selection and refresh | working tree | passed | Verified 19 states on both 320 and 1,280 px screens including empty query values, history navigation and updated results. Checked a refresh at 390 px. |

## Next / open issues
The first render still includes the complete history.
