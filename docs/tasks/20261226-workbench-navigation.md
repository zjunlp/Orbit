# Protect edits and reading position in the workbench
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep an open report responsive during Run updates and return users to the exact view they were reading or editing.

## Changes
The router marks the initial entry and new native anchors so declining a multi-entry traversal returns to the edited Run. The navigation shell counts active Runs directly from the existing snapshot. Each page retains its own subscriptions. Evaluation pages restore offsets by filter and cursor, and loading or failed reads preserve the last offset.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Web typecheck, Biome and focused unit tests | working tree | passed | 8 files checked, 41 tests |
| Chromium with an isolated production build and synthetic APIs | working tree | passed | Run notes, Runs workspace, evaluation list and long history. Repeated anchors, Ctrl-click, interrupted reads and a 205-job history also checked. |
| Chromium with 10,000 Runs and a 5,000-Trial report | working tree | passed | 32 unrelated stream updates previously triggered 128 full Trial filters and 32 large sorts. Both counts fell to zero. Badge and Trial state changes remained visible. |

## Next / open issues
These browser checks used synthetic events and HTTP responses. Real workers and other browser engines were outside this check.
