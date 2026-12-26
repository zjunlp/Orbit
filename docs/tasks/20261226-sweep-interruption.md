# Show how to inspect a sweep after a submission error
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Help users check accepted Runs before retrying a partially submitted sweep.

## Changes
Preserve the error and report the number of confirmed submissions, the first confirmed ID when available and a shell-quoted read command. Distinguish an uncertain last response from a refusal. Leave successful output and request counts unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI with a local HTTP fixture | before and after | passed | Reproduced a lost second acknowledgement using the installed CLI. Confirmed recovery with a synthetic SQLite history for automatic, reused, empty, quoted and manual groups, including requests 50, 51 and 52. |
| Submission behavior | working tree | passed | 47 existing tests. Checked first and later refusals, timeout, service failure, preflight and successful text and JSON output. No automatic retry. |

## Next / open issues
The message covers submission errors. An interrupt signal or a later wait failure is outside this path.
