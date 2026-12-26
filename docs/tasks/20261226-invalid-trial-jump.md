# Bring invalid Trials and new result pages into view
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Show users the result of opening invalid Trials or paging through a long report.

## Changes
Focus the results section and scroll to it after explicit navigation. Keep polling and text filters from moving the keyboard focus.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with simulated HTTP | before and after | passed | 16 combinations of live and published data, filters and viewports. At 320 px wide, the first invalid Trial moved from y=1063 to y=433. After paging, Tab reached task search. |
| Report workspace | working tree | passed | Existing browser fixture, 18 unit tests, type check and production build passed. |

## Next / open issues
The active filters still determine which Trials are displayed.
