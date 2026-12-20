# Multi-chain scheduling replay
branch: feat/scheduling-p2 · status: completed · updated: 2026-12-16

## Goal
Compare job and startup scheduling policies offline with identical workloads and resource limits.

## Changes
- Use the same discrete-event loop for P0 calibration and multi-job studies. Preserve verification dependencies, cleanup and publication barriers.
- Fit phase slowdown from disjoint historical traces. Integrate recorded load before replay, including optional background traces.
- Compare shared FIFO, chain rotation, feedback priority, reservation with backfill, adaptive starts and a joint rule. Keep actual future releases and service durations out of dispatch inputs.
- Document the [manifest, controls and diagnostics](../guides/scheduling-measurement.md#多实验离线回放). No daemon or public API changes in this phase.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Replay tests | 8d1d4cb6 + P0 + P2 | passed | 18 synthetic tests including dependency timing, exposure integration, aging, caps and forecast misses |
| pnpm verify | same | passed | 1,906 tests passed, 49 skipped. Python 3.11 and CI SDK dependencies |
| Live policy trials | same | not_run | Offline study only |

## Next / open issues
Measure cross-load prediction error and compare against fixed service times. Test policy effects with randomized equal-budget trials before considering live admission.
