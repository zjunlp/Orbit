# Include completed remote mirrors in local folder sizes
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Report the bytes retained by the primary when execution took place elsewhere.

## Changes
Schedule a local size scan after synchronization commits. Retry missing measurements on restart. Skip incomplete mirrors and discard late results for replaced records.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Focused tests | working tree | passed | Three cases covered completion, retry and deletion. |
| Two loopback daemons and SQLite | working tree | passed | A synthetic finished Run with real logs, metrics and ATIF conversion measured 31,940 bytes on the primary and 38,436 on the worker. Permission recovery resumed the transfer. A restart repaired the local total without fetching again. Resource probes were simulated and HTTP was direct. |

## Next / open issues
These totals exclude files retained only on a worker and shared caches.
