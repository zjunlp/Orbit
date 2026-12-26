# Skip unused Trial data when exporting experiment configurations
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Export scores and task order for official and legacy evaluations without rebuilding their calibration details.

## Changes
Reuse the existing comparison Trial query and compute the same summary as the Job detail view. Keep calibration and full Trial reads in the detail path.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and SDK over local HTTP | before and after | passed | Synthetic SQLite Job with 1,024 Trials in batches of 256. Median CLI time fell from 1,742 to 802 ms and SDK time from 1,714 to 992 ms. One request each with identical exports apart from export time. |
| Independent comparison | working tree | passed | Seven synthetic Jobs covering legacy task order, official scores, repeated IDs, rescoring and calibration. Normal detail reads retained calibration. |

## Next / open issues
The ordinary history summary path is unchanged.
