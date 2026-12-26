# Keep large sample inputs out of evaluation list reads
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid transferring per-sample data to JavaScript when the list needs only Job headers.

## Changes
On a cache miss, return small documents directly and let SQLite omit large task and sample inputs from documents over 1 KiB. Parse the existing header and aggregate the same Trials. Full reads and cached summaries are unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite measurements | before and after | passed | Eleven interleaved cold cache measurements with synthetic plans. A 50,000-sample Job without Trials went from 78 to 28 ms. A 5,000-sample Job with 5,000 completed Trials went from 36 to 31 ms. |
| Small records | before and after | passed | 25 measurements per version with fresh summary caches. 200 one-task Jobs took 2.71 to 2.77 ms and 200 Jobs of 512 tasks took 12.31 to 5.13 ms. |
| Focused comparisons | working tree | passed | 167 tests and independent checks of 1,012 small Jobs, 12 large plans or prompt maps, cache hits and rollback passed. |

## Next / open issues
The cutoff is a performance choice. Reading 1,000 very small Jobs cost about 0.5 ms more with a cold cache.
