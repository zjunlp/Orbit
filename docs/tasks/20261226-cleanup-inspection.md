# Point failed evaluation waits to the affected Run
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Distinguish a failed cleanup from a failed verification on another Run.

## Changes
Show the inspection command for the first affected Run while keeping the full list. Include incomplete cleanup in the Trial issues shown by bench show.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI, history and reports | working tree | passed | 96 tests and Orbit typecheck |
| Command replay | working tree | passed | 24 cases including replayed timeout and cleanup failures on distinct Runs. The client returned captured records. |

## Next / open issues
The daemon continues retrying cleanup. Inspect the lease before treating resources as free.
