# Read phase events without resource samples for timing views
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce the cost of inspecting long evaluations with frequent resource measurements.

## Changes
Exclude resource samples when reading a timeline or a schedule trace. Use the same column aliases and event schema for regular logs, paged reads and timing. Preserve complete event logs for other consumers.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite comparison | working tree | passed | 105 independent event selections including pages and cursors. Synthetic schedule traces and timelines with waiting, malformed scheduling events and unknown event kinds matched apart from the snapshot timestamp. |
| Timeline measurement | before and after | passed | 500 synthetic Runs in SQLite, seven interleaved calls per version. Median 64.6 to 29.5 ms with 30 samples per Run and 136.1 to 35.0 ms with 90. Without samples, 32.2 to 31.7 ms. |
| Related checks | working tree | passed | 94 tests in seven suites, types and formatting passed. |

## Next / open issues
This skips decoding and transferring sample payloads. The database still examines the event kinds.
