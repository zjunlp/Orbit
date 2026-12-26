# Run list keyboard selection
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep keyboard selection and navigation on the visibly focused item.

## Changes
Follow focus within selectable rows and move it with the arrow keys. Keep Trial links and their pager from selecting the parent group.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | before and after | passed | With simulated responses, Tab then x selected the focused Run instead of the preceding group. Checked mixed mouse and keyboard input, opening links, group selection and Trial pagination. |

## Next / open issues
Other browsers were not exercised.
