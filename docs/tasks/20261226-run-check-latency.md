# Run preflight latency and folder validation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Report invalid Run folders before a check or smoke Run and reduce the time spent waiting for local checks.

## Changes
Use the existing Folder schema when building Run and sweep requests. Once eligible nodes are known, run independent Docker image, placement and Docker mode checks concurrently. Report them in their previous order. Keep submission and dispatch checks unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CPU preflight | before and after | passed | Local service with a cached image. Cold check 635 to 391 ms. Six warm checks had medians near 455 and 215 ms. Manual, unknown node and missing dataset outcomes agreed. |
| CPU Docker | working tree | passed | Real permission and startup capacity scenarios. Output and metrics recorded, queued work started after the slot cleared and leases released after cleanup. |
| CLI | working tree | passed | Invalid folders failed before daemon startup, including smoke requests. Valid Unicode and root folders retained their behavior. |
| Focused tests | working tree | passed | 283 tests, including scheduler, manual placement and simulated cluster checks. |

## Next / open issues
A cold automatic check can still sample twice. A single-snapshot prototype increased warm latency. No admission behavior was changed.
