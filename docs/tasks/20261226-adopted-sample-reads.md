# Reduce temporary allocations when reading adopted samples
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Preserve report order and exact Trial coverage without building additional ID sets.

## Changes
Consume entries from the local Trial lookup as samples are collected. Detect duplicates and missing rows from that lookup. Keep the caller's result untouched.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SDK comparison | before and after | passed | 3,906 synthetic cases. At 35,000 rows, peak Python allocations inside the function fell from 23.12 to 18.62 MiB. |
| Installed CLI and SDK | working tree | passed | Fresh offline install, pip check and local HTTP over synthetic SQLite reports. Two revisions with 3,000 samples each matched on repeated reads, including failure messages for mismatched rows. |

## Next / open issues
The returned list still contains every selected sample.
