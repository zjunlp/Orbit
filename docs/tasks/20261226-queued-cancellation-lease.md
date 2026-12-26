# Look up the active lease of a queued Run during cancellation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid returning unrelated active lease IDs for each queued cancellation.

## Changes
Filter single Run lookups in SQLite. Preserve the set lookup for batch waits and all cleanup requirements.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Private SQLite | before and after | passed | 512 queued cancellations with 512 unrelated active leases took 1.06 s then 0.67 s in a synthetic workload. |
| CPU Docker | working tree | passed | Cancelled one live and two queued Runs. The live lease was released after cleanup. Neither sibling received a lease. |

## Next / open issues
The existing state index can still scan unrelated active leases.
