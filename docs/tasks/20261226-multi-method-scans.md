# Group trials once when summarizing multiple methods
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid repeated full trial scans during evaluation detail reads, report publication and comparison.

## Changes
Group each job's trials by method once per operation. Keep the original method order, empty methods and sample ordering. Only the report's own grouped arrays are sorted.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Synthetic trial sets | before and after | passed | 128 methods and 32,000 trials. Median of five interleaved measurements in ms, summary 110 to 17, report 193 to 99 and comparison 139 to 52. Single-method timings were comparable or slightly slower. |
| Semantic comparison | before and after | passed | 224 cases with immutable inputs, multiple jobs, legacy seeds, sample plans and official metrics produced the same results and Run lookup order. |
| Bench and report suites | working tree | passed | 286 tests passed. |

## Next / open issues
Grouping does not avoid the work of sorting all entries or rendering the final report.
