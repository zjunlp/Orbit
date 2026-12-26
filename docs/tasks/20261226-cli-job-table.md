# Load less evidence when printing a Job in the terminal
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid transferring large batch plans and reviews to print a table that uses neither.

## Changes
Use the optional table display hint for text output. Keep previous scores and issues. Full detail requests, JSON, configuration reads and calibration reports keep all their fields. Older daemons can ignore the hint.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI over local HTTP | before and after | passed | With 1,024 synthetic Trials in batches of 256, the response shrank from 44,740,921 to 751,953 bytes. Median time fell from 2,775 to 779 ms and peak RSS from 399 to 144 MiB. All 71,006 output bytes matched. |
| Compatibility | working tree | passed | 128 SQLite and HTTP cases with old and new clients and daemons. Ordinary and policy calibration, terminal output, JSON and historical scores matched. Focused tests passed on both source trees. |

## Next / open issues
Earlier attempts, past scores and the frozen Job still contribute to the response.
