# Publish workspace trajectories with the Agent home owner
branch: fix/workspace-trajectory-owner · status: completed · updated: 2026-12-19

## Goal
Keep private Loop and MiniAgent trajectories readable by the original Agent home owner when a root container cannot complete its ownership hook.

## Changes
Capture the home owner before candidate execution. When root writes to a non-root home, transfer the open temporary file to that owner before each atomic publication. Keep mode `0600`, clean up failed writes, and leave the normal hooks and evaluation checks in place.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Workspace driver tests | working tree | passed | Nine offline cases, including simulated ownership transfer and failure. |
| Docker fixture with root-only parent directory | working tree | failed | The host reader could not traverse the synthetic parent even when the file owner was correct. |
| Docker fixture with daemon-owned directories | working tree | passed | Real root container, no hooks, synthetic Loop and MiniAgent responses. Host verified owner, private mode and readable content for four files. Cleanup completed. |
| pnpm verify | working tree | failed | Documentation link checked before this task record existed. |
| pnpm verify after adding task record | working tree | passed | 2,039 tests passed, 59 skipped. Build passed. |

## Next / open issues
Rebuild the workspace executable for future registrations. The parent directories must be accessible to the daemon. Other Agent implementations retain their normal finalization path.
