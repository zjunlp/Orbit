# Poll running calibration Jobs without reloading every Trial
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid scanning and transferring all Trial details on each ordinary calibration poll.

## Changes
Use the Job view while a standard calibration remains running. Read full details on the first poll, at the transition and during policy calibration.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI, local HTTP and SQLite | before and after | passed | Synthetic progress with 2,000 Trials. A running poll fell from 901,870 to 2,179 bytes, with an extra status read at transition. Output matched. |
| Polling checks | working tree | passed | 76 focused tests and ten independent timing cases, including legacy responses, cancellation, cleanup and deadlines. |

## Next / open issues
The poll interval and timeout are unchanged. Older daemons may still return the full response.
