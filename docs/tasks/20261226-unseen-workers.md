# Avoid a registry read for every local queue entry
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep a local queue responsive when the daemon has never observed a worker.

## Changes
Return an empty dispatch list when the observed worker map is empty. Unseen registrations are observation-only. The initial heartbeat, registration and periodic refresh still discover workers. Explicit status and diagnostic requests still read the registry directly.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Scheduler and SQLite | before and after | passed | With synthetic resources and a saturated start limit, median time per pass fell from 61 to 34 ms for 1,000 queued Runs and 267 to 146 ms for 5,000. Reasons and leases agreed. |
| Isolated daemon | working tree | passed | Status and diagnostics reflected broken, legacy and repaired registrations between heartbeats. A simulated worker connected, disconnected and recovered. |
| Cluster, scheduler and related tests | working tree | passed | 121 checks with test doubles for remote operations. |

## Next / open issues
With no observed workers, a background log about external registry edits can wait for the next heartbeat. No live SSH worker was used.
