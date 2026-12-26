# Guide evaluation setup to the selected Agent
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Help users find the right credential command without abandoning a draft.

## Changes
Focus the expanded Agent when its details page opens. Distinguish an empty compatible profile list from an unselected profile. Point to the existing setup and refresh actions.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with simulated responses | before and after | passed | Twelve built-in Agent names were visible on arrival at 320 px, up from two. Keyboard focus reached the matching credentials action. Search, refresh and manual selection kept focus under user control. |
| Evaluation draft | working tree | passed | Three empty configurations reached review after simulated profile creation and manual refresh. The draft survived and the browser made no extra requests. All 41 focused tests passed. |

## Next / open issues
No login or model call was performed.
