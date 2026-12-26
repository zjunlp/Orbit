# Read Run completion evidence in order by page
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce the wait for the final result of a large evaluation.

## Changes
Look up frozen Run IDs in pages of 1,000 using an ordered SQLite join. Preserve the first missing Run error, cleanup and lease checks.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local SQLite poll | before and after | passed | Median terminal poll latency fell from 32.6 to 23.4 ms for 1,000 synthetic Trials and from 343 to 248 ms for 10,000. Excludes client startup. |
| Focused suites and parity | working tree | passed | 51 tests passed. Independent comparisons across 98 cases covered page boundaries, duplicates, missing Runs, cleanup and failure order. |

## Next / open issues
On the same fixture a missing first Run took 5.3 ms to report compared with 0.15 ms before. Paging limits temporary sorting work.
