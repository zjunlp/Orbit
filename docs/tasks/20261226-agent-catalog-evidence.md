# Read a single valid Trial for each Agent evidence link
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid repeatedly loading entire scoring histories when the Agent catalog refreshes.

## Changes
Use the methods from the newest Job with a valid result for the Agent. Within that Job, select the latest valid Trial ID and end time in SQLite. Keep the existing ID tie break and timestamp fallback.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Agent catalog | before and after | passed | Real SQLite, synthetic Jobs and simulated Agent availability. Matched complete responses across 40 randomized histories including ties, missing end times and multiple configurations per Agent. |
| Seven timed reads | before and after | passed | Median 205 to 61 ms for one Job with 4,096 Trials and three past scores per Trial. Median 51 to 46 ms across 32 Jobs with 256 Trials each. |

## Next / open issues
These timings exclude model startup and network latency.
