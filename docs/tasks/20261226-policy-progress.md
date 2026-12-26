# Distinguish manual policy rescoring from cleanup
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Show accurate progress when resuming a policy check that was scored again after acceptance.

## Changes
The CLI checks the existing Trial states before announcing cleanup. The catalog has only the calibration summary, so it describes both possible pending phases. No extra requests are needed.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and catalog | working tree | passed | 46 tests. Replayed a two-episode policy request with SQLite and synthetic Trial details. Active verification and initial cleanup now produce separate CLI messages. |

## Next / open issues
Use the Job details for the exact progress of a pending check.
