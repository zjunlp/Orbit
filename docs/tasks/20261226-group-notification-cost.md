# Stop processing group notifications when a member is active
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid allocating a full history array on each completion while notifications are enabled.

## Changes
Scan the existing Run iterator once, using the incoming Run state for the transition. Return on the first active member or report the success count after the last member finishes.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with simulated notifications | before and after | passed | For 512 transitions among 20,000 Runs, group members near the start took 231 to 5 ms and members near the end took 225 to 89 ms. |
| Notification and store checks | working tree | passed | 28 unit tests and 3,500 synthetic comparisons including 763 notifications. |

## Next / open issues
The final notification still scans the full list.
