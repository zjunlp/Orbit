# Keep the language button inside the guide header at large text sizes
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Preserve the active chapter when focusing the language control on a narrow screen.

## Changes
Limit the minimum button height to the height of the sticky header. A clipped control could cause the browser to scroll upward on focus and select the previous section.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with enlarged text | before and after | passed | At a width of 320 CSS pixels and 32 px text, the button started 1.59 px above the viewport. Focusing it moved the selection. The corrected button starts at zero. |
| Language switching | working tree | passed | 22 viewport and font combinations on both source snapshots. All 88 switches kept the URL and active chapter aligned. Checked keyboard, pointer and delayed font loads separately. |

## Next / open issues
The scroll and chapter selection rules are unchanged.
