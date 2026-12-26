# Read accumulated CLI log output in larger chunks
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce repeated requests while catching up on long logs.

## Changes
Keep the first read and live polls small. Request up to 1 MiB only for known unread bytes, observing output backpressure and replaying replaced logs.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local CLI, HTTP and SQLite | before and after | passed | Synthetic 32 MiB logs. Text requests dropped from 129 to 33 and Chinese text with emoji from 130 to 34. Twenty output comparisons matched. |
| Focused tests | working tree | passed | 54 tests, plus independent replay, conflict, tail, UTF-8 and backpressure checks. |

## Next / open issues
Throughput depends on the output consumer and connection.
