# Restore the timing table position after inspecting a Run
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep the reader on the correct row when returning to a long Job timing table.

## Changes
Use the existing scroll restoration hook once the report and timing table are ready. Separate positions by Job, revision and Run page. Manual pagination moves to the table heading.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Installed CLI, local API and Chromium | working tree | passed | With 60 synthetic Trials and 120 Runs, returned to the second page at desktop and two mobile widths. Verified a 700 ms delayed response and one timeline read per visit. |
| Browser navigation | working tree | passed | Checked Trials, Timing, live and saved report transitions, back and forward navigation and manual paging. Both builds passed their Web unit suites. |

## Next / open issues
Timing still covers the entire Job across attempts and revisions.
