# Preserve the current remote lease across a retry
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep an earlier worker's missing-Run reply from requeuing work already accepted elsewhere
or reporting cleanup before the current worker has confirmed cancellation.

## Changes

- Exclude in-flight submissions when each mirror pass starts. A new dispatch removes that
  Run from the pass, including on a retry to the same worker.
- Check the current synchronization record after lookup. Ignore superseded replies before
  applying events, resetting logs or reporting a connection failure.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Delayed worker replies | 7e879065 + changes | passed | Real SQLite, temporary files and explicit worker doubles. Eight stalled lookups reproduced the race. The second worker now keeps its active lease, cancellation request, note and folder. |
| Same worker retries | 7e879065 + changes | passed | Late missing records, disconnections, recovery events and event errors left the new placement intact. The next pass completed. |
| Focused checks | 7e879065 + changes | passed | 49 remote records tests and nine remote evaluation tests with simulated transport, Orbit type checking and Biome on both TypeScript files. |
| Two local daemons and Docker | working tree | passed | Three CPU cases covered remote records, restart, evaluation and cleanup. No SSH or live cross-machine handoff. |

## Next / open issues

The worker still needs to report consistent state for a single accepted placement.
