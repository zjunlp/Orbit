# Reuse unchanged Job summaries across Overview requests
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid aggregating the same Trials separately for catalog, Agent, method and evaluation lists.

## Changes
Have history readers reuse the existing bounded writer cache with headers projected from the Jobs already loaded. Aggregate older history directly without filling the cache with old rows. Transaction reads and oversized entries retain their previous behavior.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Overview comparison | before and after | passed | Real SQLite with synthetic data and simulated registrations, five warm measurements. With 10,000 valid Trials the four reads took 397 to 212 ms after a Job update and 322 to 138 ms without changes. Aggregate scans fell from four to one and three to zero respectively. |
| Invalidation and pagination | working tree | passed | Independent comparisons covered rollback, deletion, recreation and isolated returned objects. Warmed older rows, read up to 2,000 Jobs and reread the first 1,000 without an additional Trial aggregation. |

## Next / open issues
Entries over 16 KiB still require aggregation. A warm history read with 5,000 empty synthetic Jobs cost about 2 ms more than direct aggregation.
