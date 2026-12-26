# Show a lookup command when an evaluation submission loses its reply
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Help CLI users locate an evaluation after an uncertain submission.

## Changes
In text mode, show the request lookup or the jobs list when bench run or bench submit loses confirmation. Keep JSON output, explicit rejections and accepted-job waiting unchanged. Never retry the submission here.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local HTTP and SQLite | before and after | passed | Dropped the reply after persistence with Trial execution disabled. Twelve cases across the original and revised CLI submitted exactly once. The suggested commands retrieved the original Jobs. |
| CLI comparisons | working tree | passed | 126 simulated responses. The hint changed 25 text errors and 101 other outputs matched. |

## Next / open issues
Without a request ID the user must identify the evaluation in the jobs list.
