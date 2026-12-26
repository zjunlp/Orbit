# Reuse the pending count when filtering evaluation history
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid rescanning unchanged Trials on every refresh of a filtered list.

## Changes
Store the pending flag with the existing bounded Job summary. The writer uses it during SQL filtering when available. Transactions, read-only connections and missing entries use the existing outcome query. Job and Trial writes invalidate the summary as before.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite and synthetic evaluations | before and after | passed | 50 Jobs and 50,000 Trials. Median warm verifying page reads fell from 76.36 to 0.32 ms. Cold reads were similar. Checked method membership, rollback, ID reuse and state changes. |
| Filtered lists | working tree | passed | 256 independent combinations per snapshot with 1,017 Jobs. Compared keys, full records, cursors and search across cache eviction. |

## Next / open issues
Assumes the existing single daemon writer and current Job records. Out-of-band database writes can make summaries stale.
