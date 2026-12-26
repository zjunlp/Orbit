# Keep evaluation selections and results consistent
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Preserve the reviewed task list during setup and make the CLI and Web agree about evaluation state and available data.

## Changes
- Preserve the selected tasks on refresh. Show missing and unsupported IDs in the step where the catalog changed, with a link back to task selection.
- Keep the evaluation actions menu inside the narrow screen layout.
- Show setup errors and check results alongside the controls that triggered them. Keep long messages scrollable on small screens.
- Mark completed Jobs with pending scores as verifying. Keep cancellation visible while results are pending in the CLI and Web. Retain the existing filters and stored state in JSON.
- Explain when Agent sizing data is unavailable and omit configuration history links with no matching history.
- Point to the affected parent path if a tutorial cannot be created there. Reuse the existing filesystem lookup.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Setup refresh | working tree | passed | Chromium with simulated catalog changes retained three selected tasks when the catalog expanded to six. Tested missing tasks during configuration and review, including the all-unavailable case. |
| Tutorial paths | working tree | passed | Local CLI and HTTP with temporary directories. A missing parent or a file in its place returned 400. A valid path returned 201. |
| Sizing | working tree | passed | The offline CPU tutorial had 12 successful Runs but no Agent solve. Compared the new CLI explanation and verified identical JSON and resource suggestions. |
| Job state | working tree | passed | Real SQLite with a delayed simulated cancellation. Checked pending cancellation, rescoring and final completion. Chromium with simulated responses displayed both pending states from 320 to 1,280 pixels. |
| Results menu | working tree | passed | Chromium with simulated read-only responses. Verified menu placement and pointer targets in 95 combinations of viewport and report state, plus keyboard navigation. |
| Mobile form | working tree | passed | Chromium with simulated responses. Tested tap, Enter, reverse tab order and long check messages on phone and desktop layouts. |

## Next / open issues
No paid inference or live GPU measurements.
