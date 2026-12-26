# Read current profiles once per synchronous trajectory pass
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid repeated profile reads for each string in a long trajectory or transcript.

## Changes
Resolve the redactor after asynchronous media loading. Use a fresh instance when preparing the response and when displaying the submitter transcript.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Run and evidence tests | working tree | passed | 99 tests and type checking. |
| Synthetic ATIF and local stores | working tree | passed | A 1,600-step trajectory required one profile read per later access and two when generated. Replacing synthetic profile values during media loading and between reads produced the same masked output as before. |

## Next / open issues
No redactor is retained across requests.
