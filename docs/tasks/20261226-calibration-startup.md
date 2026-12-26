# Read just the calibration plans for startup timers and rescores
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce startup work for installations with retained or cancelled evaluations.

## Changes
Use the calibration query before and after Trial recovery. Keep both reads because recovery can advance an evaluation. Preserve the full query that enforces cancellation and legacy recovery.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Startup measurement | before and after | passed | Real BenchService.start with isolated SQLite and synthetic records. Seven interleaved calls. Median 256.5 to 54.7 ms with 100 ordinary evaluations of 5,000 tasks and five calibrations, 28.4 to 4.0 ms with 1,000 cancelled records, 0.93 to 1.09 ms for a single small plan. |
| Recovery comparison | working tree | passed | 18 combinations of state, adapter and calibration type produced the same 32 effects with side-effect doubles. Policy, service and coverage checks passed. |

## Next / open issues
The timings cover startup work in the evaluation service, not scheduling actual Runs.
