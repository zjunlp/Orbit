# Reuse the supported task listing for split allocation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Shorten creation and verification of large frozen partitions.

## Changes
Project the supported IDs and suites once. Serialize those two string fields in the existing canonical order for the v1 listing. Keep order-independent task-set digests for each partition.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Compatibility | before and after | passed | 540 generated comparisons and 510 independent cases included full manifests, task file contents, Unicode, ordering, older population data and invalid records. |
| Split measurements | before and after | passed | Median of seven interleaved calls on 50,000 synthetic tasks. Stratified splits took 598 to 501 ms, unstratified splits 675 to 590 ms. |
| Integration | working tree | passed | 166 tests in six suites, types and formatting passed. |

## Next / open issues
Times cover in-memory split creation. File transfer and execution were outside this measurement.
