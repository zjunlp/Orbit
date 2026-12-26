# Count local starts independently of the history page limit
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Include a local Compose environment still waiting for its first startup even when many newer Runs are active. Avoid loading full Run specifications for this count.

## Changes
Read IDs and states for local starting Runs and running Compose candidates. Retain the scheduler's existing first-start marker handling, capacity rules and checks before dispatch.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite with synthetic telemetry | before and after | passed | With 10,001 newer running rows an older unstarted Compose environment was previously missed. Both local starts are now counted. Remote Runs are excluded and the first-start marker removes the environment from the count. |
| Startup cost | before and after | passed | At 512 synthetic active leases, median startup counting fell from 14.7 to 1.8 ms. Full admission fell from 26.5 to 17.0 ms. |
| Scheduler and storage suites | working tree | passed | 233 tests passed. |
| Real CPU Docker | working tree | passed | Four concurrent submissions with the startup limit set to one. Three waited, start intervals did not overlap, all leases released and all containers removed. |

## Next / open issues
GPU and remote dispatch were not exercised by the real CPU test.
