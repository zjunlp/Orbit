# Show pending cancellation in the CLI
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Distinguish an accepted stop request from a completed cancellation.

## Changes
Share the Run detail cancellation text with the cancel and list commands. Explain the scope of unfinished work only for a multi-episode execution batch with a pending or completed cancellation.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local cancellation | working tree | passed | 13 synthetic cases with SQLite, the Run service and CLI, including manually queued work, training tags and single-member batches. Remote states were fixtures. |
| Status comparison | working tree | passed | 432 combinations of state, stop request, cleanup and tags with a CLI client double. The multi-member refinement was exercised separately. All 88 focused tests passed. |

## Next / open issues
The CLI still returns as soon as the stop request is accepted.
