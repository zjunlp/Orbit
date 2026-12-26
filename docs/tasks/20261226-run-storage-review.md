# Review selected Runs before deleting an evaluation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep the deletion scope stable while evaluations change and make large folder lists responsive.

## Changes
- Show the exact Run IDs in the Job deletion dialog, including selections outside the filter.
  Block confirmation when group membership, selection or eligibility changes.
- Send the reviewed IDs to the guarded deletion endpoint. A conflict asks the user to review
  the Job again. The workbench never retries with an unconditional delete.
- Search folders by full path and page through 50 results at a time. Keep the selected path and
  its parents accessible and limit move suggestions while allowing new destinations.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Concurrent rescore | before fix | failed | A synthetic verifier joined after two Runs were selected. The dialog still accepted deletion of all three. |
| Runs workspace in Chromium | working tree | passed | Synthetic HTTP and events. A new member blocked Enter. A server conflict kept the selection intact. Folder search, paging and clearing worked with the keyboard and at 320 px. |
| 5,000 folder nodes | before and after | passed | In one local Chromium comparison the initial document shrank from 31,633 to 1,946 elements. Typing nine search characters took 6.44 s then 0.91 s. |
| Targeted Web checks | working tree | passed | 46 tests across four suites, Web type checking and Biome. |

## Next / open issues
The browser still reads the full folder index. Older daemons need an upgrade to support
guarded Job deletion from the workbench. These checks used synthetic data only.
