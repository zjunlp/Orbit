# Schedule export and interactive inspection
branch: feat/schedule-trace · status: completed · updated: 2026-12-19

## Goal
Inspect a shared schedule across evaluations and external measurements in Orbit Web.

## Changes
- Share the versioned [schedule format](../guides/schedule-trace.md) and validation between the daemon and browser. Export jobs from the CLI or a read-only API.
- Reconstruct logical lanes from leases. Inspect concurrent stages, queue waits, associated trials, external samples and reference limits over a selected interval.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Contract, index, export and endpoint tests | working tree | passed | Includes an isolated daemon with a fake ASI runner |
| Chromium | working tree | passed | Built Web, isolated daemon, synthetic file round trip, local import and zoom |
| Cross-job export | working tree | passed | After cleanup, CLI, daemon and browser agree for two jobs using a fake ASI runner |
| `pnpm verify` | working tree | passed | CI Python environment with asyncio.timeout and NumPy. 2,044 tests passed and 59 skipped. |

## Next / open issues
Model and tool timing requires attributed spans from producers. Global metrics do not identify individual calls.
