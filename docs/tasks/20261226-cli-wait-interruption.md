# Show the Run ID and a way to continue after a wait loses its connection
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Recover a submitted Run from a noninteractive wait without resubmission.

## Changes
Keep the original error and show a command to wait for the current Run. For a missing endpoint or Run, show how to inspect recent Runs. Keep the exit status, JSON output and normal progress unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local CLI with simulated HTTP | working tree | passed | Reproduced interruptions during initial and long reads for single and multiple Runs. Invoked the suggested wait command and confirmed there were no new submissions. |
| Independent client comparison | working tree | passed | 432 cases covering successful and failed Runs, manual placement, interrupted cleanup, JSON and HTTP errors. Request order and standard output were unchanged. |

## Next / open issues
The command follows the affected Run only. A group may also contain Runs from other submissions.
