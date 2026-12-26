# Show the first accepted Run while submitting a sweep or installing an Agent
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep accepted work identifiable if a terminal is interrupted before the final output.

## Changes
Print the group and first accepted Run when an interactive sweep spans multiple Runs. Show the install ID and follow command before waiting for logs. Reuse existing responses and keep piped, detached and JSON output unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Terminal and isolated daemon | working tree | passed | A real npm install of Codex 0.177.3 displayed the follow command before the install log. The installed CLI reported the requested release. |
| CLI with simulated clients | before and after | passed | Compared 40 install cases and 144 sweep cases. Progress followed acceptance and preserved request order, output and exit status in non-interactive workflows. |

## Next / open issues
Only the first accepted ID is known when a sweep is interrupted. Inspect the group for later submissions.
