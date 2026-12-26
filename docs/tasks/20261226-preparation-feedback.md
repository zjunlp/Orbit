# Bring preparation results and errors into view
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep the result of a preparation action visible on small screens and with keyboard input.

## Changes
Focus each newly mounted preparation record, preview or submission error using the existing section. Background refreshes leave the user in place.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic HTTP data | before and after | passed | Across five viewport sizes, the preview, first submission and continuation were visible. At 320 px the next step previously appeared above the viewport. |
| Delayed status and submission failure | working tree | passed | A delayed status update preserved an edit, scroll and keyboard focus. A rejected keyboard submission brought its message into view. The preparation suite passed 15 checks. |

## Next / open issues
No external resources were fetched by these interface checks.
