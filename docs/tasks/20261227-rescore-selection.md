# Reject invalid rescore filters before modifying trials
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Keep a malformed request for a subset of trials from rescoring every eligible trial.

## Changes
- Reject query parameters, malformed JSON and unknown fields at the rescore endpoint.
- Keep an omitted body and an empty object as explicit requests for all eligible trials.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite and HTTP handlers | before | failed | A singular trial key or a truncated request archived both scores in a two-trial fixture. |
| SQLite and HTTP handlers | working tree | passed | Both failures returned 400 and preserved scores. A valid subset selected one trial. Empty requests still selected both. |
| Daemon and native fixture | working tree | passed | An attempted URL filter returned 400. Invalid bodies left the original verification intact and an explicit method filter rescored the saved output. |

## Next / open issues
Use the JSON fields `tasks`, `methods` and `trials` for selection.
