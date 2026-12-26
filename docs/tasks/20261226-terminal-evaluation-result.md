# Show evaluation results after an interactive wait
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let a user see the result without fetching job details again after a successful wait.

## Changes
Print the declared official result and coverage on an interactive stderr. Without an official rule, show the primary task mean and valid counts from the received summary. Keep stdout, JSON, failure messages and exit status. Explain how implicit defaults affect retries.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI checks | working tree | passed | 110 tests and TypeScript passed. Independent review compared 90 detailed job displays and 360 terminal and JSON waits with a poll double. |
| CPU Docker and a pseudo-terminal | working tree | passed | A real daemon returned the expected result for wait, run and submit. Replaying both original requests kept the same jobs and cleanup status. |

## Next / open issues
A retry should use the original command. The daemon distinguishes a missing field from an explicit default.
