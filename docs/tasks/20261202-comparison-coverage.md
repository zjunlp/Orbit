# Reliable Run aggregation and metric coverage
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Make Run comparison show which observations support an aggregate, preserve distinct configurations and keep differently sampled curves usable.

## Changes
- Structured remaining-parameter keys prevent delimiter collisions and distinguish missing values from empty strings. Labels stay readable; configuration differences, explicit empty/missing values and linked Run identities remain visible while aggregating.
- Latest-value cells show per-metric contribution/total and retained-read counts. Explain that each Run contributes its latest observation, possibly at a different step; standard deviation is the sample statistic. The wide table supports local keyboard scrolling.
- Group curves average only shared displayed steps from members with points, sorted by step with last-duplicate semantics. No interpolation. Coverage exposes missing/retained reads, sampling and limited step overlap. Without shared steps, show individual curves with Run IDs and separate colors instead of an empty mean legend.
- Hover carries original series identity through raw/smoothed expansion, so valid names ending in `#1` are no longer mistaken for faint individual curves; legend keys also use series identity when display labels collide.
- Scope: Web comparison and existing chart helpers; no experiment execution, state, API contract or benchmark-scoring changes.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Missing metric reproduction | f1b971f + browser fixture | failed (expected) | Three-Run group showed a mean and standard deviation without revealing that only two Runs contributed. |
| Parameter grouping reproduction | f1b971f + browser fixture | failed (expected) | Two distinct remaining-parameter combinations containing spaces/equals collapsed into one group. |
| Initial static checks | working tree | failed | Corrected semantic scroll-region markup, suppression placement and explicit fixture types/assertions; final Web typecheck passed. |
| Initial pointer browser | working tree | failed | Test pointer landed just outside the chart's maximum-X boundary; corrected the coordinate to the actual plot interior. |
| Final-review legend reproduction | working tree + extended fixture | failed (expected) | Different parameter groups with identical display labels produced duplicate React keys; legend identity now uses the original series index. |
| Chart helper tests | working tree | passed | 10 tests, including shared-step intersection, no fabricated overlap, sorting/duplicates, finite observations, bounded sparse data and original series identity. |
| Metrics browser | working tree | passed | All 24 groups in real Chromium, explicit API/SSE fixtures. New cases cover partial/sampled/retained values, retry recovery, names ending in #1, exact actual mean data, parameter collisions, missing/empty values, aggregation switching and 320/390 px keyboard scrolling. Existing paging, pressure, hover/zoom, navigation and recovery cases pass. Screenshots reviewed. |
| First pnpm verify | before final legend correction | passed | Format/lint, types, boundaries, Python syntax, 1,930 tests (49 scripts + 1,485 Orbit + 396 Web), 53 existing skips, Web and CLI builds. |
| Final legend browser checks | working tree | passed | Rechecked all three parameter-identity fixtures, duplicate display labels, partial/sampled coverage, retained-value recovery, mean hover, mobile keyboard scrolling and aggregation switching after the final correction. |
| Final pnpm verify | working tree | passed | Repeated after the legend correction: all checks, 1,930 tests, 53 existing skips and both builds passed. |
| Real Docker/GPU/Agent experiment | working tree | not_run | Only Web comparison and chart metadata changed. |

## Next / open issues
These are descriptive Run aggregates grouped by parameters, not formal benchmark estimates; other execution-condition differences remain available for inspection.
