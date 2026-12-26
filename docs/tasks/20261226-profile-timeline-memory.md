# Build profiles as each Job timeline arrives
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid retaining every loaded timeline while profiling several Jobs.

## Changes
Consume CLI inputs in order. Retain only the state, durations and measurements needed for each group. Continue to collect partial Jobs before deciding whether to display profiles.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Offline CLI | before and after | passed | 24 synthetic timelines with 49,152 Runs. Median peak RSS fell from 354 to 314 MiB with byte-identical JSON. Three runs per implementation. |
| Input order and profiles | working tree | passed | 144 independent cases with local files and simulated API responses, including shared Runs, candidate grouping and partial measurements. |

## Next / open issues
The first duplicate Run or incompatible timeline is reported before attempting later input files.
