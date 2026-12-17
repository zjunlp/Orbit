# Shared adaptive Docker admission
branch: feat/online-lpt-caas · status: completed · updated: 2026-12-17

## Goal
Compare local ordering policies with a common concurrency controller while retaining the fixed default.

## Changes
- Add [optional AIMD admission](../guides/feedback-scheduling.md#自适应并发) for Docker and Compose. Respect the configured ceiling, the separate startup gate and existing leases. Reject static partitions in adaptive mode.
- Observe valid Trials after cleanup and commit, with separate successful Run rates for non-benchmark traffic. Combine host and optional gateway pressure with observed saturation.
- Record window events and dispatch snapshots. Show effective limits and pressure in CLI and Web. Restart resets learning.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | branch | passed | 2,004 tests passed, 59 opt-in or unavailable checks skipped. Includes deterministic windows, synthetic pressure and SQLite admission checks for FIFO, adapted CAAS, feedback-first and lookahead. |
| Live daemon | branch | passed | Adapted CAAS with synthetic gateway pressure, two process holders and a real Docker Run. Confirmed non-preemptive decrease and cleanup. |
| Offline framework checks | branch | passed | 40 Docker Runs with scripted candidates and synthetic tasks. FIFO and feedback-first used DGM and RRSI. Adapted CAAS used GEPA and OPRO. Verified growth from 1 to 2, dispatch estimates and lease release. |
| Browser | branch | passed | Chromium with synthetic resource reports, including narrow layout and old nodes. |
| Full benchmarks and model gateway | branch | not_run | No production model connections or benchmark data. |

## Next / open issues
Measure convergence, contention and valid feedback throughput on representative workloads, including long periods without completions. Verify upstream gateway freshness before enabling its signal.
