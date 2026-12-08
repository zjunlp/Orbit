# Recover temporary benchmark completion read failures
branch: feat/rsi-execution-monitoring · status: completed · updated: 2026-12-09

## Goal
Keep a healthy benchmark evaluation alive when a temporary HTTP read failure interrupts the completion barrier.

## Changes
- Retry only read operations on the retained Job and Runs, with at most five attempts per read.
- Retry connection failures, read timeouts and transient HTTP statuses; preserve explicit client errors and cleanup failures.
- Preserve the existing terminal-trial, terminal-execution, cleanup and released-lease barrier. Never resubmit or cancel from the retry loop.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Completion barrier regression | working tree | passed | Explicit client doubles cover connection/server/timeout recovery, bounded failure, authentication/not-found/conflict errors and unchanged cleanup checks |
| Full verification | working tree | passed | `pnpm verify` with bounded workers: 1,736 tests passed, 46 conditional skips; format, types, boundaries and build passed |
| Real loopback fault injection | working tree | passed | A controlled connection reset in front of a retained real Docker evaluation recovered on the same Job and confirmed cleanup; no new executions or substitute scores |

## Next / open issues
Retries are limited to five attempts per read. Persistent transport failures still surface; authentication, missing records, conflicts and cleanup failures remain errors. This does not add automatic framework checkpoint recovery.
