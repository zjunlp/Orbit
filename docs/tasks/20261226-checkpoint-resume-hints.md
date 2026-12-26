# Show usable checkpoint recovery commands
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Distinguish session continuation from restoring files in a new Run.

## Changes
Use the original remaining-time calculation for recovery, CLI hints and Web actions. Explain pending cleanup and exhausted budgets in place. Show an example command for a files-only checkpoint.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local CPU Docker | before and after | passed | A failed command retained an output file. The old command failed without creating a Run. The new example listed the saved file and cleanup completed. Structured show output remained unchanged. |
| Timing and hints | working tree | passed | 630 implementation comparisons and 720 independent checks with synthetic Runs covered measured execution and historical times. 50 related tests passed. |
| Web | working tree | passed | 11 Chromium scenarios with synthetic HTTP and SSE, the existing note browser suite, ten component tests, types and build passed. |

## Next / open issues
Native Agent sessions and GPU checkpoints were not exercised in the Docker check.
