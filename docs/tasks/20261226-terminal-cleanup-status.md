# Show outstanding cleanup in Run listings
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Explain why a finished Run may still be holding resources.

## Changes
Show pending or failed cleanup in the existing INFO column of terminal Runs. Keep execution state, cancellation hints, lease handling and waiting unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI with local HTTP and SQLite | before and after | passed | Compared all, group and folder listings. A single read showed the cleanup state. JSON and the default active list were unchanged. |
| Run display | working tree | passed | 77 focused tests and 168 independent combinations of state, cleanup, cancellation and reason. |

## Next / open issues
A running evaluation still reports pending until the existing completion checks run.
