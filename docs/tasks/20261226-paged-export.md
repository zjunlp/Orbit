# Write exported sample evidence one page at a time
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid keeping the full sample selection and serialized output in memory together.

## Changes
Stream query pages into staged samples.jsonl, updating the byte budget, count and digest before publishing the package.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and local HTTP | before and after | passed | SQLite with 160 synthetic 1 MiB feedback entries and 2,501 score rows. Identical payloads. Peak daemon memory for feedback fell from 639–649 MiB to 333 MiB. |
| Export checks | working tree | passed | 57 tests. Additional checks covered mixed ATIF and chat exports, empty selections, cancellation and read failures. |

## Next / open issues
Report selection is frozen before export. Inline evidence is read after the selected trajectories, so a trajectory error can surface first.
