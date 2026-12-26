# Avoid reading the frozen plan for a historical report
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Read a specific revision without decoding every prompt in the original job.

## Changes
Keep the cached revision lookup. For uncached historical reads, check job existence via the state column before fetching the report. Leave the publication checks on latest reads.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Report and evidence tests | working tree | passed | 82 tests. Independent comparison of 21 requests against SQLite included pending publication, deletion, stale revisions and paging. |
| Local HTTP with synthetic data | before and after | passed | With 5,000 tasks and 800-byte prompts, median pinned report time fell from 77 to 48 ms and one-sample evidence from 50 to 25 ms. |

## Next / open issues
An uncached revision still requires decoding its report.
