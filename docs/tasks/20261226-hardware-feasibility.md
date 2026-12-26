# Reuse hardware probes without computing admission on each submission
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep feasibility checks fast when other Runs hold many leases.

## Changes
Share host probes, disk and configuration reads. Use physical capacities for local feasibility. Retain live lease accounting for admission, placement previews and dispatch.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Synthetic scheduling | before and after | passed | 408 comparisons of feasibility and placement. With 128 existing leases, queuing 40 CPU Runs took 269 ms then 135 ms. |
| CPU Docker | working tree | passed | Three checks covered dropped replies and restart, manual placement and cancellation. |
| Focused tests | working tree | passed | 342 existing checks and types. |

## Next / open issues
Lease records are read on admission. A malformed unrelated lease can surface later. GPU and remote telemetry were synthetic.
