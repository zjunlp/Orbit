# Decode stored Jobs and report revisions one row at a time
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Lower peak memory when reading retained method and benchmark history, recovery Jobs or complete reports.

## Changes
Iterate the existing SQLite queries and parse into the result arrays in order. Reuse the same Job decoder as the paginated list.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Isolated Node processes and private SQLite | before and after | passed | For 625 synthetic Jobs the median process peak fell from 318 to 253 MiB for methods and 316 to 252 MiB for recovery. Outputs matched across all four reads. |
| Focused tests | working tree | passed | 191 existing checks and types. Read-only access, invalid records and transaction rollback were checked separately. |

## Next / open issues
Complete history responses still contain all decoded records.
