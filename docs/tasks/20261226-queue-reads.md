# Read only the queue fields a request needs
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep resource polling, worker heartbeats and placement estimates responsive during large runs.

## Changes
Select ordered IDs and reasons for the resource ledger. Count all queued Runs for worker heartbeats and exclude only manual holds for placement estimates. Admission still reads full Runs.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Queue and cluster suites | working tree | passed | 156 checks including mixed automatic and manual placement. |
| In-memory SQLite | before and after | passed | Matched the original order, reasons and counts for 0 to 10,000 synthetic Runs. At 4,096 queued, median ledger projection fell from 109 to 20 ms over seven reads. |
| Private daemon and CLI | working tree | passed | Two manual holds survived restart. A real Docker CPU Run finished, cancellation emptied the queue and no lease remained. |

## Next / open issues
The timing covers SQLite and decoding only. No multi-host latency measurement.
