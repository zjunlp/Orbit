# Describe the selected baselines and model grading
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid promising that calibration never uses a model.

## Changes
Describe the reference solution only when selected. Mention grading calls for benchmarks with an LLM judge.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic fixtures | working tree | passed | Four capability and selection combinations showed the expected descriptions. |
| Judged adapter | working tree | passed | The empty and oracle paths made no solve call. Each verification used a single simulated model call. |

## Next / open issues
No paid model was invoked.
