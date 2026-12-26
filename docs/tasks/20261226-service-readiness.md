# Wait for paused or restarting dependencies before executing a Run
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Prevent a stale healthy flag from making an interrupted dependency appear ready.

## Changes
Recheck paused and restarting Docker services within the existing deadline. During shutdown record any outstanding interruption before stopping the service. Keep the main command outcome, evaluation validity and cleanup separate.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Docker test doubles | working tree | passed | Five new cases failed before the fix. Tests cover recovery, timeout and invalid infrastructure outcomes with the grader score retained. |
| Real CPU Docker | working tree | passed | A paused service reported Running=true. Its successful main command kept its result, service failure was recorded and the lease was released after cleanup. Reverse-order shutdown with volumes also passed. |
| Automatic restart on CPU Docker | working tree | passed | After seven real retries Docker still reported Running=true with exit 23. The Run recorded restarting, kept its successful command and released its lease. No test resources remained. A synthetic grader score stayed visible as invalid. |

## Next / open issues
The daemon checks dependencies at readiness and shutdown. It does not promise continuous service monitoring.
