# Reduce repeated reads of worker reservations
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep a busy worker or a backlog of log transfers from slowing down a long queue.

## Changes

- Read active leases from open remote synchronization records in one query. Include
  unconfirmed placements, cancellation and lost workers awaiting cleanup.
- Defer the query until a worker is eligible. Reuse the result within a scheduling pass
  until a remote Run or synchronization record changes. Always check current worker reports.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local placement | before fix | failed | A local winner caused a remote mirror scan. With 1,000 queued Runs, eight active worker leases and 32 pending log transfers, a stable pass fetched 40,000 complete remote Runs. |
| Same SQLite fixture | working tree | passed | One query returned eight projections. No full remote Runs were fetched. The wait reason and zero dispatches were unchanged. One pass fell from 1,696 to 165 ms with simulated workers. |
| Scheduler, placement, storage and mirroring | working tree | passed | 269 tests across nine suites plus a projection test for pending cancellation, lease release and completed transfers. Tested remote writes and startup changes mid-pass. |
| Two local daemons and Docker | working tree | passed | Three CPU tests covered record transfer, restart and a remote evaluation with local verification. |

## Next / open issues

The timing comparison measures a single synthetic queue. It does not measure production throughput.
