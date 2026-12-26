# Restore the comparison position after inspecting a score
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let readers return to a filtered comparison at their previous vertical position.

## Changes
Use the existing scroll restoration hook with the comparison query. Wait for the comparison and any legacy condition lookup.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium | working tree | passed | Synthetic comparison with 130 improved tasks. Restored page two at 390 and 1280 px. A delayed legacy reply, editing, pagination and polling also passed. |
| Web regression | working tree | passed | Comparison browser suite, 22 unit checks, type check and build. |

## Next / open issues
Changes in row height can shift the task at the restored offset.
