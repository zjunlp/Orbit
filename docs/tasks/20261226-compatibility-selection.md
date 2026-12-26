# Keep compatibility actions near the selected cell
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make the selected combination and its action reachable in a tall compatibility matrix.

## Changes
Keep the detail panel in view, reveal the selected cell and let keyboard activation move focus to the panel before the next Tab. Wrap long Agent names within the visible matrix.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | working tree | passed | A production Web build with synthetic data covered pointer and keyboard selection, browser return and repeated activation of the same cell. An independent check covered 48 keyboard selections across six viewport sizes. |
| Narrow screens | working tree | passed | At 320 px a 61-character column shrank from 455 to 172 px without truncating its name. Ordinary columns and desktop dimensions were unchanged. |

## Next / open issues
The matrix remains horizontally scrollable.
