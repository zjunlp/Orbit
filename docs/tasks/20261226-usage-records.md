# Avoid holding every Trial in memory when reading resource usage
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep large reviews out of the working set for resource estimates.

## Changes
Read the Job headers and compare setups before iterating their Trials. Skip Jobs with no Agent methods and reuse the Store iterator for the others. Retain the existing Run and batch aggregation.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| HTTP over synthetic SQLite Jobs | before and after | passed | With eight Jobs containing 8,192 Trials and incompatible setups, Trial reads fell from 8,192 to zero. For compatible Jobs with 12 KiB reviews the median peak RSS fell from 374 to 347 MiB. |
| Control and Agent methods | working tree | passed | Verified unchanged results for oracle, empty, mixed and repeated Jobs and for 256 samples sharing one Run. 50 related tests passed. |

## Next / open issues
Runs needed to calculate per-task usage are still retained for aggregation.
