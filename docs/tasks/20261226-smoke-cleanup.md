# Explain why a successful smoke command can block submission
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Show users when cleanup prevented a main Run from starting.

## Changes
Share the wait status text with smoke results. Point to Run details when cleanup failed and retain the log link for command failures.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Real CPU Docker | working tree | passed | A smoke command exiting 17 blocked the main Run. A successful smoke command launched one main Run. All three Runs finished cleanup. |
| Failure combinations | working tree | passed | 32 Run and sweep cases with a client double, plus 32 independent status comparisons including cleanup failures. Existing exit codes, JSON and wait text matched. |

## Next / open issues
Cleanup failures were simulated. The real checks did not leave failed cleanup behind.
