# Derive node capacity and active leases from the same read
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep worker heartbeats and local resource responses consistent when a lease changes during a probe.

## Changes
Read leases once after the probe and calculate admission, remaining capacity and queue status without another asynchronous boundary. Preserve the existing hardware cache and launch-time admission checks.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Resource tests | working tree | passed | 181 tests. The additional heartbeat assertion failed before the fix and passed afterward. |
| SQLite and HTTP routes | before and after | passed | Synthetic hardware. Creating and releasing leases while probing yielded consistent responses. With 512 leases, the worker heartbeat median fell from 19.67 ms to 15.92 ms over 31 interleaved rounds. |

## Next / open issues
Hardware readings retain their normal sampling interval. The lease list is refreshed for each request.
