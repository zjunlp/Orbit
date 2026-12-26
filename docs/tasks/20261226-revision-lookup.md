# Find parent method revisions without loading all evaluations
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep parent lookup cheap when an evaluation follows a recent method, including after large sweeps. Avoid retaining task and sample data for unrelated evaluations.

## Changes
Read methods and recorded revisions in descending creation order. Resolve all requested parents in one pass, stopping at the last match. The existing method resolver still supplies approximate revisions for legacy entries. Exact identity references retain their own job lookup.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite and revision planning | before and after | passed | Median of three runs with 10,003 synthetic jobs, most with 256 tasks. Recent parent 627 to under 1 ms, oldest 581 to 199 ms, missing 484 to 169 ms. These timings exclude task discovery and execution. |
| Stored method semantics | before and after | passed | Recorded, legacy, mixed and repeated parents, orphan revision fields, missing references and exact identity checks were compared against the prior implementation. |
| Submission and history suites | working tree | passed | 207 tests passed, including recorded and legacy parents behind 10,001 unrelated jobs. |

## Next / open issues
A missing or old parent can still require a full history scan. The lookup creates no index or persistent cache.
