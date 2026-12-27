# Revalidate unchanged configuration and evaluation history
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Avoid repeated history scans and serialization while Overview, Configurations or Evaluations stays open.

## Changes
- Reuse the existing weak ETag mechanism for the requested metric and normalized summary filters. Keep a separate validator per visible page and overview backfill.
- Update the read time on a successful 304. Require a full response on a different query or a daemon restart. Older daemons still send the list.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Conditional reads | before | failed | The daemon rebuilt an unchanged response. The workbench could not reuse its result on a 304. |
| HTTP and Web tests | working tree | passed | Checked metric, cursor, state, search, page size, missing lists, changed validators and writes. |
| In-memory SQLite and HTTP routes | working tree | passed | With 32 synthetic Jobs and 16,000 Trials, median repeat reads fell from 80 to 0.23 ms for configurations and 0.81 to 0.16 ms for summaries. Full bodies matched across restart. Transactions bypassed validation. |
| Chromium and local daemon | working tree | passed | A folder update forced fresh results. A new search sent no old validator. With 205 synthetic Jobs, all four Overview queries returned 200 initially and 304 on each of 13 unchanged polls. |

## Next / open issues
Any database write can cause a full refresh. Timings exclude browser rendering and network transfer.
