# Load live Trial details only for methods with valid results
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce history refresh cost while evaluations are queued or still collecting their first results.

## Changes
Use the current summary to skip detail reads when there are no valid live results. Group valid Trials once per Job. Prefer published entries when available.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Timing comparison | before and after | passed | Real SQLite with synthetic queue data, seven interleaved measurements after warmup. One method and 10,000 pending Trials took 133 to 45 ms. With 128 methods and 32,000 pending Trials the median fell from 439 to 142 ms. |
| History equivalence | before and after | passed | 256 mixed live and published cases including 432 paired results matched, including metric changes and missing scores. |
| Focused tests | working tree | passed | 40 existing tests and the type check passed. |

## Next / open issues
Single-method histories with valid live results still load and process all Trials for that Job.
