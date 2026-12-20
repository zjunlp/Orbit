# Scheduling P0 measurement and offline replay
branch: feat/scheduling-p0 · status: completed · updated: 2026-12-15

## Goal
Account for evaluation and feedback time, inspect resource use, and calibrate a fixed-service replay without changing admission or search.

## Changes
- Extend Run events and optional cgroup I/O counters. Derive timeline v2 with physical lease and logical Trial accounting, SDK phase callbacks, Web inspection, profiles and resource samples.
- Compare observed admission order with FIFO and verification-first offline. See [measurement guide](../guides/scheduling-measurement.md) for scope and assumptions.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| pnpm verify | 8d1d4cb6 + P0 | passed | 1,894 tests passed, 49 skipped. Used Python 3.11 and the pinned CI dependencies after a first run lacked NumPy |
| SDK callbacks and recovery | same | passed | 71 tests with CLI test doubles |
| CPU Docker, private daemon | same | passed | Three deterministic offline tasks, six cleaned Runs. Online and file profiles match. Observed-order execution error 2.28% |
| Docker startup and recovery | P0 development | passed | Two install and restart controls with local scripts. Separate cgroup control observed a 4 MiB write |
| Chromium report workspace | same | passed | Synthetic report and timeline, details and JSON download |
| GPU, live model and multi-node | same | not_run | Local CPU instrumentation and offline calibration scope |

## Next / open issues
Run paired controls on fixed candidates. Collect provider-side metrics separately. Replay excludes dynamic contention and feedback-driven arrivals.
