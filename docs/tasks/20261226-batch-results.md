# Avoid repeated work on selected Trials and shared Runs
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep bulk rescoring and resource comparisons responsive as evaluations grow.

## Changes
- Validate task, method and Trial filters independently before intersecting them in stored order. Preserve repeated unknown inputs in diagnostics.
- Read Jobs and Trials directly for comparison and usage. Only the detail view needs calibration and per-method summaries.
- Reuse a completed shared solve within a usage request. Each task still accounts for its own attempts.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite rescore | before and after | passed | Selected 5,000 IDs from 10,000 synthetic Trials with a task filter. Median elapsed time through 1,000 writes fell from 880 to 215 ms. Rolled back each run before dispatch. |
| Usage | before and after | passed | 2,048 synthetic Trials in groups of 64 required 32 Run reads instead of 2,048. The usage rows matched exactly. |
| Resource view | working tree | passed | Chromium with simulated responses covered missing measurements, shared budgets and retries. |

## Next / open issues
No live model calls or GPU allocation.
