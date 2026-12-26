# Keep large evaluation batches responsive
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Reduce repeated decoding of the same Job and allow other requests to run during a long cancellation.

## Changes

- Reuse one immutable Job in the writer's Trial reads. Invalidate it on changes to that Job,
  bypass it in transactions and on read-only connections, and index planned samples by ID.
- Read just the current folder inside Run acceptance. Let the event loop handle other work
  between batches of 32 Trials or stop requests.
- Update only the queued stop field in the cancellation transaction. Use the updated record
  as the event snapshot and keep one ordered event per affected Run.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Event loop | before fix | failed | 192 pending Trials finished before a waiting immediate could run. |
| Bulk cancellation | before and after | passed | 2,500 queued Runs, in-memory SQLite and simulated Run completion. Full Job reads fell from 7,502 to 4, time to all verdicts from 4,352 to 1,494 ms and longest observed event-loop delay from 4,352 to 220 ms. |
| State integrity | working tree | passed | Eight focused checks included mutation attempts, an independent reader, rollback, deletion, a repeated stop, delayed admission and restart. |
| Local Docker | working tree | passed | Three CPU tasks with a concurrency limit of one. The queued pair never leased. |

## Next / open issues

The timings exclude model execution, report construction and filesystem cleanup. Applying
the cancellation markers still requires a single synchronous transaction.
