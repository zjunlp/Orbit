# Return keyboard focus to the selected Trial after Back
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let keyboard users resume inspecting a long filtered list at the Trial they opened.

## Changes
Remember the activated link, history position and vertical offset in memory. Restore after the list loads. Abandon pending focus on interaction or if the link is gone.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium, original list | before fix | failed | Back dropped focus to the document body. A delayed report selector shifted the row on repeated visits. |
| Chromium with synthetic API | working tree | passed | Desktop and 320 px layouts, eight narrow returns, disabled session storage, pointer navigation, removed rows, search focus and wheel input while loading. |
| Integrated browser suites | working tree | passed | Report workspace and 5,000-Trial history passed with the shared router and conditional reads. |

## Next / open issues
The memory of the link is intentionally lost on full reload. Pointer navigation uses normal scroll restoration.
