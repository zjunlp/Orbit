# Read selected Trials when rescoring a few samples
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid parsing a full Job when the user asks to rescore specific Trial IDs.

## Changes
Read unique selected IDs in the original Trial order, scoped to the named Job. Keep whole Job validation for task and method filters. Rescore the selected Trials using the existing publication and verification flow.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI via local HTTP | before and after | passed | 1,024 synthetic Trials in batches of 256. Median text submission fell from 1,723 to 651 ms and JSON from 1,523 to 655 ms. One request each with verification paused. |
| Selection and state | working tree | passed | 43 independent SQLite cases covering cross-Job IDs, duplicates, unknown values, existing history and rescoring in progress. Checked transaction rollbacks and output order. |

## Next / open issues
These timings measure acceptance only. The verifier runs separately.
