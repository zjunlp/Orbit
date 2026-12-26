# Remove a Run batch without repeatedly scanning leases
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Limit time spent holding the SQLite write transaction when users remove large batches.

## Changes

Match all selected Run IDs in a single lease deletion. Preserve the single-ID path and
the indexed deletes of Runs, events and worker synchronization records. Keep metadata
changes in one transaction before filesystem cleanup.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Legacy lease IDs | before changes | failed | Five entries with duplicates and a missing Run led to five scans of the lease table. |
| Temporary WAL database | before and after | passed | 50,000 synthetic Runs. Deleting 512 took 4,478 then 49 ms in one comparison. Checked an unrelated Run and forced rollback to verify row counts and events. |
| Storage, evidence, submission, scheduler, worker and cleanup | working tree | passed | 398 checks across 13 suites. Included multiple leases per Run, quoted IDs, unselected records and transaction failure. |

## Next / open issues

The timing measures database operations. Actual file and image removal time depends on the retained data.
