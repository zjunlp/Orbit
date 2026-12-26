# Protect local records during remote synchronization
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep log and metric copies attached to the right Run. A storage or transport failure
must leave a retryable transfer without losing a confirmed cleanup result.

## Changes

- Record directory and file identity during transfers. Validate open file descriptors
  before truncating or appending. Create private files exclusively.
- Bound simultaneous transfers and reject oversized byte streams as soon as they exceed
  the requested range. Read node registrations once per pass.
- Refuse mismatched Run and event IDs. Keep recovery events pending when the log reset
  fails. Suppress duplicate diagnostics for an unchanged transfer error.
- Hold the output directories open across extraction. Preserve pending status on a dropped
  stream or local conflict, and reuse the recorded digest for identical results.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Record replacement | before fix | failed | Six cases reproduced writes through links, an unrelated log reset, and writes to files or directories swapped while waiting for bytes. |
| Local SQLite and HTTP fixtures | working tree | passed | 58 checks in three suites with real temporary paths and explicit worker doubles. Covered repeated replacement, restoration, held leases, stream cancellation, 35 pending transfers and query failure recovery. |
| Output transfer | working tree | passed | 18 output and remote evaluation checks, 26 cluster checks. Simulated worker replies over 60 iterations left no directory handles open. |
| Two local daemons and Docker | working tree | passed | Three CPU checks covering record transfer, restart and remote evaluation. No multi-host network was exercised. |
| Restart timing | working tree | passed | A repeat initially raced the first worker heartbeat. The test now waits for the worker before the single manual sync. All three CPU checks passed again with the original byte comparisons. |

## Next / open issues

The daemon checks the original directory while the transfer is active. It cannot recover
files removed outside Orbit. Staging paths with uncertain ownership are left untouched.
