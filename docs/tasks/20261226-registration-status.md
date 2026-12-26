# Show queue and cleanup progress for detached downloads and preparations
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make a completed transfer distinguishable from a completed registration.

## Changes
Use the Run already in the status response for the first line of human-readable output. Show waiting for cleanup and point to the Run on cleanup failure. Preserve JSON, exit codes and action details.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Detached dataset pull | working tree | passed | A local checksum-pinned file and real Docker cleanup. Status showed pending cleanup after the process succeeded and reported the dataset only after registration. |
| CLI behavior | working tree | passed | Eight recorded response comparisons, 40 simulated client scenarios and 35 independent cases. Each command made one status request and retained JSON, exit codes and subsequent output. |
| Focused tests | working tree | passed | 42 tests passed across five suites. |

## Next / open issues
Queue and cleanup durations are unchanged.
