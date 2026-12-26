# Resource queues and server edits during recovery
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep worker queue links and server execution settings reliable when part of a refresh fails. Reduce repeated Run counting during searches.

## Changes
- Wait for complete Run history before correcting a worker queue page. A pending page no longer shows rows from another page.
- Keep host inputs editable but block registration and mode changes while verifying a server update or after a ledger error. Retry uses the existing refresh. Registration feedback follows the latest node report.
- Count starting and running Runs once per Run list. Separate local records from remote counts by node.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Web typecheck, focused Biome, adaptive and placement tests | working tree | passed | 6 unit tests |
| `test:browser:gpu-memory` | working tree | passed | 28 Chromium checks with synthetic API and event streams, including a 1,012-Run history, a delayed second page, HTTP 503, reconnect, registration retry, keyboard and 320 px layout. |
| Queue search probe | before and after | passed | In Vite development with React Strict Mode, typing `00001` over 20,000 queued Runs triggered 330 and 650 full Run-array scans for 32 and 64 remote nodes. Both fell to zero with unchanged Runs. Both searches kept position 20,000. |

## Next / open issues
The probe counted Run filters and iterations within input events. Queue filtering and rendering still take work. Production timings, live SSH and physical GPU checks were outside these UI tests.
