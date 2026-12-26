# Copy only resource fields changed by queue reservations
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce placement overhead for requests waiting beyond the queue grace period.

## Changes
Copy CPU and memory totals and each device record before estimating released capacity. The filtered process list is already a new array. No lease is changed.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Placement and scheduling | working tree | passed | 198 tests, Biome and TypeScript passed. Independent review matched 1728 frozen synthetic inputs. |
| Host resource probe | working tree | passed | Three real host probes with 135 synthetic role and lease combinations matched without changing the inputs. No GPU workload ran. |
| Scheduler pass | before and after | passed | With synthetic external GPU load blocking 1000 requests, median pass time fell from 249 to 124 ms for eight cards. A queue with one protected head stayed near 322 ms. |

## Next / open issues
Hardware telemetry was read only. Real GPU throughput was not measured.
