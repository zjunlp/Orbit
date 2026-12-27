# Refresh scheduling eligibility after probes
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Keep held, stopping and reassigned work out of local feedback decisions after a probe.

## Changes
- Recheck queued IDs in the existing dispatch index after probes. Use keyed lookups for a sparse subset and one batch for a dense queue. Reuse that result for pending work, ranking and capacity protection.
- Skip a cancelled static share owner when finding its next eligible successor. Keep live admission and cleanup checks.
- Recompute affected decisions on placement changes. Preserve the order of older and higher-priority requests. Recheck ranked participants after the final asynchronous checks if the database changed.
- Reuse only local capacity denials for identical role constraints within the same resource snapshot. Drop them after a fresh probe. Never reuse a successful grant.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Feedback and static shares | 02c80f89 | failed | A held or stopping sibling changed the selected chain. A cancelled owner blocked its successor from protecting a mature request. |
| Reassignment | before | failed | Moving a sibling to a worker during a resource probe or peer check left its predicted duration in the local chain. Both cases selected the wrong Run. |
| Reassignment | working tree | passed | Both timings dispatched the sibling to a simulated worker and ranked the two remaining local Runs correctly. |
| Repeated placement | intermediate | failed | Interrupting the entire pass delayed an independent head through 24 changes. A hold or cancellation during final admission could still skew the ranking. |
| Repeated placement | working tree | passed | The older head started after the first probe during 24 changes. Releasing an older request reordered the queue. Late holds, stops, cancellations and worker moves changed the ranking before dispatch. |
| Consecutive peers | working tree | passed | Six synthetic checks. Releasing four unrelated peers beyond a queue boundary took one probe instead of five. Removing the boundary exposed the shorter Run. Releasing a peer or related chain still caused a new decision. |
| Final eligibility | working tree | passed | Identical decisions in 192 paired synthetic comparisons. With no writes, the final check took a median of 0.015–0.020 ms across three in-memory workloads. |
| CPU Docker reassignment | working tree | passed | Two local daemons with loopback transport. During a paused hardware probe, HTTP moved one of three queued Runs to the worker. The shorter local Run started first and both ledgers drained. |
| CPU execution | working tree | passed | Ten feedback and twelve submission, placement and recovery checks with real daemons, native processes and CPU Docker. Gateway pressure was simulated. Worker tests used local loopback. |
| Scheduler and migration tests | working tree | passed | Real scheduler and SQLite with synthetic hardware and launches. The right chain starts, the successor protects its share and the query uses runs_dispatch. |
| Sparse queue probe | working tree | passed | With 4,096 unrelated rows and 12 candidates, SQLite returned 12 eligibility rows. Dense queues still used a single batch. Hardware and launches were simulated. |
| Repeated blocked requests | working tree | passed | 1,024 queued Runs with 64 shared leases. Identical requests improved from 77 to 43 ms per tick, four interleaved classes from 72 to 42 ms. Fully distinct requests showed no consistent improvement. Synthetic resources. |

## Next / open issues
The index check measures eligibility. No production throughput claim.
