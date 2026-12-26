# Seek to Run and evaluation history cursors
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid scanning or sorting the remaining history for each page.

## Changes
Compare the creation time and ID together in SQLite. Keep the same descending order, filters, cursor format and indexes.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Store | before and after | passed | 235 synthetic page comparisons covered ties, insertion, cursor deletion, filters and search. SQLite seeks into the existing creation indexes. |
| HTTP | before and after | passed | A private daemon returned identical ordered IDs for five complete traversals of 10,001 synthetic Runs. Unfiltered time fell from 2.23 s to 0.77 s in one local comparison. |
| Pagination, evaluation history and wait | working tree | passed | 35 tests. |

## Next / open issues
Multi-state filters can still use the state index. Seeking the last empty page of a sparse group can take longer.
