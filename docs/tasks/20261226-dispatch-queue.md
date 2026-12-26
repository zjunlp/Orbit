# Keep the daemon responsive while decoding the dispatch queue
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Respond to status reads and cancellation while planning a long queue without changing dispatch order.

## Changes
Schema v20 indexes queued candidates by state, priority, creation time and ID. Complete one SQLite query before decoding its snapshot in batches of 256. Recheck admission before leasing. Keep manual and stopping Runs visible to users.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Upgrade and query plan | working tree | passed | v19 backup, no repeat backup on reopen, ordered reads and counts using the partial index without an extra sort. |
| Scheduler and storage | working tree | passed | Interleaved cancellation, manual placement, priority changes, lease checks and storage errors. |
| Synthetic differential check | working tree | passed | 15,840 Run observations matched the original queue. Real SQLite, scheduler and in-process HTTP with simulated resource probes and launches. |
| Synthetic response time | working tree | passed | With 10,000 candidates and mixed priorities, median concurrent status response over seven passes fell from 310 to 38 ms. Time to first lease fell from 306 to 214 ms. |

## Next / open issues
The snapshot still reads all candidates into memory. An upgrade creates a verified database backup. Hardware scheduling gains were not measured.
