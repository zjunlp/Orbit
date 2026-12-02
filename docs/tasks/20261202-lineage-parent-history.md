# Resolve retained lineage parents beyond recent jobs
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Allow RSI child submission to reference an older retained parent without weakening lineage validation.

## Changes
- Resolve recorded and legacy approximate parent revisions against all retained jobs through the existing store.
- Read history lazily once per submission, reusing it across declared parents; preserve missing-parent, method-name, trial and unchanged-revision checks.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Reproduction | `f895e2f` + regression tests | passed | Recorded and legacy parents both rejected after 10,001 newer unrelated metadata-only Jobs |
| Regression tests | working tree | passed | Four recorded/legacy lineage cases with real store and explicit adapter/Run/auth fixtures; with and without 10,001 newer Jobs |
| `pnpm verify` | working tree | passed | 2,100 tests (49 scripts + 1,649 Orbit + 402 Web), 54 skipped; format, lint, types, boundaries and builds passed |
| Real CPU lineage | working tree | passed | Isolated synthetic arithmetic adapter: recorded reference, 10,001 offline metadata-only Jobs, restart and two distinct scripted children with retained parent/trial references; unknown parent, unchanged content and missing trial rejected; six real solve/verify Docker Runs cleaned and leases released |
| Real model improvement | working tree | not_run | Synthetic arithmetic validates lineage admission/execution, not model inference, promotion or evolutionary gain |

## Next / open issues
Agent-wide usage and configuration revision lists retain their existing recent-job limits; deleted parents remain unavailable.
