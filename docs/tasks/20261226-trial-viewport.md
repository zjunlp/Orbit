# Keep scoring evidence visible in short viewports
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make the result file accessible when execution details or earlier scores fill the Trial header.

## Changes
Let the header scroll and reserve room for the evidence panel. Preserve the phone portrait height limit.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Installed CPU tutorial in Chromium | before change | failed | At 740, 844 and 912 px in landscape, none of the result file was visible. |
| Chromium with synthetic responses | working tree | passed | The score line was fully visible at all three widths and with fifteen earlier scores on desktop. Verified keyboard, touch scrolling, saved revisions and return navigation. |

## Next / open issues
Browser emulation covers effective viewport sizes. Physical touch devices were not tested.
