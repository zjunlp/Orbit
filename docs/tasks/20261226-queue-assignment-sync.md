# Keep queue assignments consistent across reconnects
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Users should be able to assign a newly queued Run during a stream outage and see its current assignment after reconnecting.

## Changes
Resources offers a manual Run refresh during an outage and preserves filtered pages while details are incomplete. Ledger polling keeps its existing scope. If a concurrent snapshot conflicts with a successful placement response, the workbench checks that Run once before showing its assignment.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Web typecheck, Biome, placement and Run store tests | working tree | passed | 28 tests |
| Production build in Chromium | working tree | passed | 25 resource checks with synthetic HTTP, event streams and GPU telemetry |
| Disconnected queue in Chromium | working tree | passed | 2,002 synthetic Runs. Manual refresh restored a new assignment control at 320 px. A placement race required one targeted read and no duplicate write. |

## Next / open issues
Real workers and hardware were outside these UI checks.
