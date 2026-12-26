# Recover and measure all physical Runs of a benchmark job
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep legacy solve and verifier claims, cancellation and timing evidence beyond 100,000 Runs.
Separate verification, rescores and retained attempts can exceed the number of planned episodes.

## Changes

- Restore active claims from IDs and tags in newest-first order. Ordinary cancellation checks
  active claims and linked attempts while preserving manual rescoring and batch verification.
- Look up persisted shared solves once for pending batches on recovery. Match the group,
  batch and frozen digest, including terminal claims. Reject duplicates. New submissions already
  link every member in the Run transaction.
- Read group documents in 256-row pages. Retain the fields needed for policy reports and
  timeline analysis, including historical owners, execution timestamps and cleanup state.
  Finish each page before event reads. No schema or public response changes.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Legacy claim and cancellation | before fix | failed | With 100,000 newer active Runs, the first solve was neither adopted nor cancelled. |
| Recovery, batches, timeline and calibration | working tree | passed | 85 tests in five suites, including SQLite reopen, conflicting claims and 514 physical Runs with identical submission times. |
| Bench service | working tree | passed | 84 tests passed with disposable adapter processes and explicit execution doubles. The initial sandbox run lost child stdin, confirmed with a standalone Node probe. |
| Large synthetic timelines | working tree | passed | All 100,001 Runs appeared, including the earliest owner. With 5,000 Trials containing 14.4 kB of diagnostics each, reading one Trial at a time reduced process peak memory from 377 to 228 MiB. |
| Query plans and static checks | working tree | passed | SQLite used runs_state, trials_open_job and rowid range scans. Orbit TypeScript, focused Biome and workspace boundaries passed. |

## Next / open issues

The complete timeline response still scales with its output. A restart with pending batches scans
Run groups once. Measurements used temporary SQLite and synthetic inputs. No live workloads ran.
