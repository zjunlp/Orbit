# Skip comparison data for a single evaluation per condition
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make method history cheaper when evaluations cannot be compared.

## Changes
Group evaluations by the existing comparison condition. Skip loading Trial details and scoring inputs when no other Job has that condition. Aggregate report values directly for the selected metric.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite history | before and after | passed | Seven interleaved BenchService.methods calls per version with synthetic Jobs and warm summaries. Median 100.2 to 4.2 ms on a single 10,000-Trial Job, 86.1 to 3.4 ms across four distinct conditions. Four comparable Jobs retained three comparisons at 91.7 and 92.1 ms respectively. |
| Equivalence | working tree | passed | 1,296 independent comparisons, including 432 paired results, matched. 215 tests in ten suites, formatting and types passed. |

## Next / open issues
This does not skip the report metadata or list summaries used to render the page.
