# Reduce work on the first page of a large score query
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep filtered page positions and counts stable while reducing work on immutable reports.

## Changes
Skip entire methods at their first exclusion, classify with just the two score fields and evaluation, and omit the Trial ID index for score-only requests. Evidence requests still use all matching Trials across pages.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Selection and pagination | before and after | passed | 336 synthetic queries and 1,276 pages returned identical results. Shared Run access and old verdicts were checked independently. |
| SQLite and loopback HTTP | before and after | passed | First page of 100,000 synthetic scores took 526 ms then 455 ms. Single-method latency was roughly unchanged. |
| Evidence and trajectory suites | working tree | passed | 79 existing checks and type checking. |

## Next / open issues
The first page still decodes the full report.
