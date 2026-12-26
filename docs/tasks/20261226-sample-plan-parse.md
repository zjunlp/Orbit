# Parse the submitted sample plan once
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep a large sample plan from being decoded twice during submission.

## Changes
Reuse the validated SamplePlan from BenchJobSubmission in the content check. Preserve sample IDs, duplicate detection, binding, task and profile checks.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Configuration check | before and after | passed | BenchService.check with SQLite and synthetic adapter and policy data. Median of seven interleaved runs for 1,000, 10,000 and 50,000 samples fell from 36 to 25 ms, 220 to 181 ms and 1,025 to 884 ms. Results were identical. |
| Validation behavior | working tree | passed | 14 comparisons across valid and malformed requests. All 33 existing embodied tests passed. |

## Next / open issues
The timings cover preparation only. No evaluator was run for the synthetic plans.
