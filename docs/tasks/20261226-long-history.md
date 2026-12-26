# Reviewing large evaluations in the Web workspace
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce repeated reads of settled Jobs and keep every Trial reachable in dense matrices and large sample plans.

## Changes
- Schedule the next detail read from the latest response. Active Jobs, outstanding reports and open Trials refresh after 5 seconds in current views and 15 seconds in pinned views. Settled views use 30 and 60 seconds, respectively. Failures retry after 5 seconds. Visibility changes and manual refresh still work.
- Show the first few matching scores in dense cells. Open all Trials for that task and configuration in the existing paginated list with the report revision and other filters intact.
- Search or page through 100 initial states at a time and retain the selected sample even when it is outside the current options.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Offline response and rendering checks | before fixes | passed | An explicit 2,000-Trial fixture with eight scores per Trial produced a 5.45 MB detail response. A 50-task matrix with 100 repeats per task passed all 5,000 scores to the renderer. |
| Web typecheck, focused Biome and Vitest | working tree | passed | 55 tests across six files, including 100,000 sample options, pinned links, rechecks and polling. |
| `test:browser:long-history` | working tree | passed | Isolated Vite and local Chromium with simulated HTTP, clock and visibility. Checked automatic and manual recovery, return to foreground, 300 initial Trial links for 5,000 samples, pagination, browser Back, selection and 320 px layout. |
| Live workloads | working tree | not_run | Synthetic fixtures exercise the UI without launching a daemon or scheduling Runs. |

## Next / open issues
Each detail refresh still transfers the full Job with its Trials. View pagination limits rendered controls and links.
