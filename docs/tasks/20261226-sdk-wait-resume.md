# Show the Job ID when an SDK wait loses the connection
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make the interrupted evaluation easy to check from the terminal.

## Changes
Use the existing transient error classification to show a wait command for the same Job. Preserve the original error, ticket, exception fields and retry counts. Keep cleanup and missing Job messages intact.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SDK and CLI over local HTTP | working tree | passed | Simulated lost connections, HTTP 503, missing Job and cleanup failure. Resumed the same Job and read its report with the original ticket. All requests were reads. |
| SDK comparison | working tree | passed | 191 cases with subprocess and sleep doubles. Existing suites passed on both code lines. |

## Next / open issues
The message does not resubmit the evaluation or change the retry policy.
