# Keep the selected configuration visible in the Trial matrix
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid a page of blank cells before the results for a selected configuration.

## Changes
Use the selected configuration for the matrix columns. Task and seed filters apply to cells while the mean still covers the complete configuration in the selected report.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium and synthetic reports | working tree | passed | Checked current and pinned revisions at four widths with six configurations, 53 tasks and two seeds. At 320 px the first result moved from x=732 to x=193. Clearing the filter restored all columns. The mean stayed unchanged. |
| Navigation | working tree | passed | Paging, returning from a Trial, pending data, similarly named configurations and request counts passed. |

## Next / open issues
No real model outputs were used.
