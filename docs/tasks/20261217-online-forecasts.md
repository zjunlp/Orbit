# Online scheduling estimates from a cold start
branch: feat/online-lpt-caas · status: completed · updated: 2026-12-17

## Goal
Use causal, release-local observations for all duration and feedback policies without requiring a profiling run.

## Changes
- Freeze stage and incoming transition metadata in [framework hints](../guides/rsi-evaluation.md#measured-progress-for-concurrent-chains). Exclude held-out work. Preserve existing tickets and optional priors.
- Derive per-phase medians from committed physical leases and stage-specific continuations from closed search batches. Share estimates across [scheduling policies](../guides/feedback-scheduling.md), including active and queued work. Preserve the submitted request.
- Record the selected Run's estimates, sample counts and missing-successor fallback. Expose dispatch coverage in CLI timelines and estimates in Web.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | branch | passed | 1,987 passed, 58 skipped under default settings. Format, types, boundaries and builds passed. |
| Scheduling and timeline tests | branch | passed | 102 focused checks plus nine opt-in daemon cases with process and Docker backends. |
| Offline Docker controls | branch | passed | 56 physical Runs across DGM, RRSI, GEPA and OPRO with scripted candidates and synthetic tasks. Checked dispatcher estimates against lease timestamps, held-out exclusion and cleanup. Exercised feedback-first, Online LPT and SJF-CP. |
| Restart control | branch | passed | Real process Runs. Solve sample counts progressed from zero to one to two after restarts and reset to zero under a fresh release. |
| SDK and provider tests | branch | passed | 147 tests with offline doubles, including replay, unknown and skipped branches, legacy hints and held-out isolation. |
| Full benchmark workloads | branch | not_run | No production models or benchmark data. |

## Next / open issues
Verify observation coverage, cold-start costs and prediction error on the target workloads. Each comparable method and dataset needs a distinct chain within a release.
