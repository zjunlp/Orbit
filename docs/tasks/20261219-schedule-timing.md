# Workspace Agent and gateway timing
branch: feat/schedule-timing · status: completed · updated: 2026-12-19

## Goal
Inspect time spent waiting on model requests and running tools within each scheduled solve.

## Changes
- Integrate [Schedule](20261219-schedule-trace.md) on the benchmark reservations branch.
- Instrument Loop and MiniAgent, correlate optional gateway durations and expose validated
  per-Run calls in [orbit.schedule v2](../guides/schedule-trace.md). Preserve v1 files.
- Inspect call counts, elapsed times, retries, incomplete data and individual stages in Web.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Collector, export, contract and Web tests | working tree | passed | Covers interrupted evidence, overlaps, symlinks and v1 |
| Packaged workspace agents | working tree | passed | Real Loop and MiniAgent, local gateway handler, simulated model replies |
| Chromium and isolated daemon | working tree | passed | Call filters, zoom, lossless v2 import and download, v1 compatibility and cross-job CLI parity with a fake ASI runner |
| Guide examples and links | working tree | passed | Request and both file versions validated |
| `pnpm verify` | working tree on 8bfba729 | passed | CI Python environment. 2,067 tests passed and 59 skipped. |
| Live inference and benchmark containers | working tree | not_run | Isolated validation kept running experiments unchanged. |

## Next / open issues
Check coverage when solver clients or tool paths change. Existing snapshots cannot recover missing calls.
