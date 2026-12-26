# Review Run events across tabs and reconnects
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep a long Run's lifecycle and its raw resource samples accessible after a temporary API failure.

## Changes
- Share the [incremental event cursor](20261226-incremental-run-events.md) across Overview and
  Events for the current Run. Pause reads on other tabs, skip replayed rows and resume on reconnect.
- Both views show read errors, the time of the last successful read and an in-place retry.
- Show up to 50 recent lifecycle entries and the sample count in Overview. View all events opens
  the chronological table, with 50 rows per page and a page selector. Notes and raw samples remain
  available there.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| 4,000 Runs and 4,322 events | before and after | passed | Synthetic data in local Vite and Chromium. With 4,320 samples, Overview fell from 34,906 to 356 document elements and Events from 26,187 to 655. Switching took 3,637 to 168 ms and 3,109 to 246 ms respectively in one comparison, including the lifecycle filtering change. |
| Run read browser checks | working tree | passed | 19 scenarios with synthetic HTTP and stream events. Covered 503, stale rows, SSE reconnect, sparse sequence numbers, replay, page boundaries, keyboard scrolling and a 320 px viewport. |
| Run notes in Chromium | working tree | passed | 14 checks with simulated submissions, including navigation, draft protection and conflict recovery. |
| Web checks | working tree | passed | 69 tests in four suites, type checking and Biome on seven files. |

## Next / open issues
The first request for a Run still loads the full event history. Pagination bounds rendered rows.
The comparison used a simulated day of samples at 20-second intervals. No physical workload ran.
