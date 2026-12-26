# Show pending results in the evaluation detail table
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make the detail header agree with the history list while rescoring.

## Changes
Share the progress label between list and detail. Include a pending count per method only while there are outstanding results. Leave JSON and job-only views unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local CLI and HTTP | before and after | passed | With 2,048 synthetic Trials, rescored 256 with execution paused. Verified running, cancelled, verifying and completed output and a single request per command. |
| History and CLI | working tree | passed | 27 independent output comparisons. Seven focused suites passed with 128 tests in the integrated tree and 125 in the isolated build. |

## Next / open issues
A job-only read omits the summary and still shows the stored state.
