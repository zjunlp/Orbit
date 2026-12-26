# Keep schedule selection when changing filters
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Inspect a Run in a filtered view, then see it alongside the rest of the schedule.

## Changes
Preserve a matching selection, its visible interval and the stage under review. Locate its lane in the new index. Discard the selection when the Run no longer matches.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | before and after | passed | Changed and cleared filters on synthetic traces. Verified cross-page selection, queued Runs without lanes, navigation between Runs of the same Trial and no extra reads. |
| Schedule viewer | working tree | passed | Checked file and gzip round trips, mobile layout and selection with a private daemon. |

## Next / open issues
Opening a different snapshot starts a new selection.
