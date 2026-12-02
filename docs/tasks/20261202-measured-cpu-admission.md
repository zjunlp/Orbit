# Attribute CPU admission to measured Run usage
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Prevent idle or unmeasured warm environments from hiding external CPU load, while avoiding double charging known Run use. Explain the same capacity in CLI and Web.

## Changes
- Replace lease-age assumptions with recent per-source CPU deltas in the existing UsageMeter; preserve full active budgets and historical usage separately.
- Handle new/reset/missing counters, PID reuse, nested cgroups and stale measurements conservatively. Extend the existing resource report with optional attribution and capacity fields; old workers remain explicit unknowns.
- Share capacity calculation across admission, queue projection and reporting; add responsive CPU summaries, legacy-worker feedback and usage guidance.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial idle-warm regression | d0e7f57 + test | failed (expected) | Synthetic 80-core host with 48 busy and an idle 32-core lease incorrectly admitted an eight-core request; only four cores were available. |
| Targeted resource regressions | working tree | passed | Initial 82 cases across CPU/GPU allocation, sampling, fairness and worker placement. |
| Format/types/boundaries | working tree | passed | pnpm check; existing large presentation-file warning remains. |
| Sampling/CLI review regressions | working tree | passed | 29 allocation/sampling cases; nested cgroup CPU/RAM deduplication retains child GPU process identities. Synthetic process and GPU counters. |
| First full verification invocation | working tree | failed | Tool session ended with signal status 143 and no exit receipt; later build output existed, but completion was not assumed. Re-ran in an isolated process group. |
| Full pnpm verify | final working tree | passed | Exit 0: format/lint/types/boundaries, 1855 tests and production builds; 52 opt-in tests skipped. |
| Real Docker warm CPU attribution | final working tree | passed | Isolated daemon, cached image, one CPU / 0.25 GB / no GPU or network. Busy-to-idle readings, preserved lease, restart baseline, same container and cleanup/release verified; task container removed. |
| Real Chromium resource workflows | working tree | passed | Thirteen workflow groups with explicit API/telemetry fixtures and production capacity functions. CPU attribution/unknown coverage, legacy workers, queues, refresh recovery and 320/390/900 px light/dark layout checks; screenshots reviewed. |
| Live GPU compute / two-machine cluster | working tree | not_run | This round changes CPU admission; GPU bookkeeping tested with explicit fixtures. No multi-machine setup used. |

## Next / open issues
CPU readings are sampled lower bounds, not instantaneous isolation guarantees; no preemption is added. Continue auditing mixed resource requests and recovery while preserving these admission and cleanup rules.
