# Recover Runs when private registries are damaged
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep cancellation and recovery available without exposing a process log or losing its outcome.

## Changes

- Persist the outcome separately from credential cleanup and process log filtering. A failed
  check holds the lease. The existing cleanup pass retries after repair, including after restart.
- Filter through the opened log descriptor and replace the source only after a complete pass.
  Refuse redirected logs and Agent homes. Never refresh a newer login from an older Run.
- Wait for a working redactor before replaying Docker logs. Keep the previous log and keep
  cancellation available during the wait. Use the same filter for service and after-phase output.
- Stop the main and service log readers together. On interruption, discard the unconfirmed
  redaction tail and wait up to two seconds for the writers. Docker can replay it on restart.
- Apply file checks and stream backpressure to filtered and unfiltered output. Report failed
  writes and incomplete reads separately from the command's outcome.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Cancellation and recovery | before fix | failed | Damaged profiles blocked queued cancellation. Damaged profiles or Agent definitions interrupted process recovery before the outcome was stored. |
| Focused tests | working tree | passed | 98 tests in 11 suites. Real temporary registries, log streams and SQLite reopen. Execution, Docker and removal were explicit doubles in the recovery tests. |
| Real Docker restart | before follower fix | failed | The old writer appended its buffered tail after shutdown and changed the log while recovery was waiting for the damaged registry. |
| Real Docker restart | working tree | passed | All four submission tests passed with network-disabled CPU containers and synthetic credentials. The original log stayed unchanged during repair, then replayed exactly once with the secret masked. |
| Log lifecycle | working tree | passed | 82 tests in nine suites. Temporary files, explicit reader doubles and simulated slow or failed writes covered shutdown, time bounds, replay, links and backpressure. |
| Formatting, types and boundaries | working tree | passed | Biome on edited files, Orbit TypeScript and workspace dependency checks. |

## Next / open issues

Restore the original profiles and Agent definitions before retrying. No real credentials or
Agent CLI were used. Disk failures were simulated without filling a disk.
