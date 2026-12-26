# Skip worker registry reads when all known nodes are observers
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid opening the registry for each queued Run if no heartbeat has identified a worker.

## Changes
Use the known node modes to skip the dispatch lookup. Continue checking the registry for known execution nodes, including those that have since gone offline.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local scheduler | before and after | passed | A queue of 1,000 Runs with an observation node took 47.1 ms before and 29.6 ms after over eleven interleaved passes using synthetic telemetry. With a worker it took 100.8 and 101.0 ms. |
| Node lifecycle | working tree | passed | Used a private registry and an explicit SSH substitute. Checked observer promotion, registration, loss of contact, malformed entries and recovery. |

## Next / open issues
With observers only, a malformed registry is still visible on the status page. Background reporting can wait until the next heartbeat. No SSH session was opened.
