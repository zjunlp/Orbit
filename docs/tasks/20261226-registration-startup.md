# Avoid scanning unrelated completed Runs during registration recovery
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce startup work on machines with extensive evaluation history.

## Changes
Schema v20 adds a partial index for successful dataset pulls and benchmark preparation. Recovery still checks cleanup and recorded results. Custom groups keep their existing query.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Migration and recovery | working tree | passed | Compared a synthetic 30,000 Run history before and after upgrade. The same 34 pulls and 36 preparations required registration. A forced index creation error rolled back and preserved the backup. |
| Startup comparison | working tree | passed | With 30,000 Runs and 30,000 Trials, median startup fell from 106 to 56 ms using local SQLite with a stub listener and resource probe. |
| Focused integration | working tree | passed | Ten suites passed 264 tests covering upgrades, disk changes, downloads, preparation, Run creation and calibration. |

## Next / open issues
An unreleased development database already at v20 without this index retains the previous query performance.
