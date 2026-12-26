# Native snapshot cleanup and concurrent cancellation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Confirm removal of native snapshots before releasing leases, without repeated Docker image
inventory scans during concurrent cleanup.

## Changes

- Include untagged images in parent-label lookups. Verify batch membership and remove only
  the requested images with parent pruning disabled.
- Share in-flight process cleanup until evidence collection finishes. Group only Runs ready
  before a scan starts. Retry failed inspections individually and preserve pending status on shutdown.
- Match both the home and parent labels for process resources. Reconcile leftover snapshots for orphan leases and terminal process Runs before releasing capacity.
- Let grouped processes collect ready siblings for up to 600 ms before scanning. Shorten the
  window after fast scans. A Run that finishes after a scan starts still requires another one.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Two instance reproduction | before label scoping | failed | A parent-only Docker query also selected resources belonging to a second home with the same Run ID. |
| Opt-in `process-cleanup.docker.test.ts` | 7e879065 + changes | passed | Four real untagged commits and two empty volumes. Reconciliation removed only the two requested images and matching volume, released both orphan leases and preserved the control parent and second home. |
| Recovery, cleanup and lease tests | 7e879065 + changes | passed | 52 checks with isolated stores and explicit resource doubles. Includes listing failures and shutdown during inspection. |
| Concurrent manual cancellation | 7e879065 + changes | passed | Isolated daemon and real Docker. Six manual Runs, one image inventory query, no launched workload or remaining lease. |
| Process rescore | before grouped batching | failed | The integration test exceeded 30 s under load. Alone, three image queries occupied 26.8 s of a 29.11 s run. |
| Process rescore and cleanup | working tree | passed | Two Docker image queries, 21.43 s in the same isolated test with a fixture adapter and unchanged deadline. 37 retry, removal, process lifecycle and recovery checks passed. |

## Next / open issues

Wall time depends on the Docker inventory. A failed list or incomplete inspection keeps the lease.
