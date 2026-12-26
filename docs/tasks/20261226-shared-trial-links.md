# Keep the selected Trial when opening a shared solve
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Return to the original evaluation result when multiple Trials share a solve Run. The Run tags identify only the first Trial.

## Changes
Propagate the owning Job, Trial and evaluation filters through the shared solve, trajectory and output links. Keep pinned reports on their original revision. Use the existing Run association when opening environment evidence. Navigate failures using the published verdict. A hidden score on a legacy report does not imply failure.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Shared solve | working tree | passed | Chromium with the production batch planner and simulated API replies. Opened the second, invalid Trial, viewed its trajectory and outputs, and returned to the same filtered result. Checked current results and revision 1. |
| Failure navigation | working tree | passed | Chromium with synthetic reports. Twelve target links matched. Checked clicks and keyboard navigation across current results, a legacy latency report and a frozen verdict. |
| Ordinary links | working tree | passed | Checked direct Run URLs, unrelated Jobs, verification Runs and single-episode solves. Current overview needed no additional Job request. |

## Next / open issues
The browser fixture exercises navigation without executing an embodied policy.
