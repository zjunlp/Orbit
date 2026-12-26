# Defer a saved directory hidden by the environment
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid creating an unused directory tree when a first-time user saves a path while
`ORBIT_DATA` already selects a different one.

## Changes
Keep validation and existing history checks. Show the environment selection and the
saved setting separately. A hidden path is prepared only on a startup that selects it.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and storage | working tree | passed | Six suites, 141 tests. An isolated home held only the config after saving. Two local daemon starts with a fixed resource probe created each empty data root only when selected. |

## Next / open issues
No existing data is moved. Users with a bound history still need its original disk.
