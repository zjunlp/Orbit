# Keep interrupted configuration changes in their original home
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Prevent a waiting CLI from changing another installation. Avoid creating an external data
directory when the configuration cannot be written.

## Changes
- Hold the Linux directory descriptor through lock acquisition, publication and unlock.
  Check the selected home after waiting and before publication. Equivalent aliases still work.
- Stage the full private JSON before creating a first data directory. An existing database
  still defers creation to daemon startup. Keep the old settings when preparation fails.
- Skip an unchanged private file and keep inherited defaults implicit. Still prepare an explicitly
  selected data directory when needed and correct permissive file modes.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Two processes, temporary homes | Before fix | failed | Both CLI setters followed a switched link to the second configuration while waiting for the first lock. |
| Same CLI and lock contention | Working tree | passed | A different home stopped both writes without creating data. An equivalent link accepted both. |
| Per-process 220-byte file limit | Before fix | failed | A short settings write left an empty external directory tree. |
| Same limit and retry | Working tree | passed | No partial settings, lock or external directory remained. Removing the limit allowed a normal first save. |
| Seven focused suites, TypeScript and Biome | Working tree | passed | 97 tests. Injected short writes, deterministic lock timing and a competing destination. Reran CLI and IPC tests outside the sandbox in temporary homes. |
| Descriptor lifetime | Working tree | passed | 100 updates including 50 injected preparation failures kept the descriptor count stable. Only config.json remained. |
| Unchanged settings | Working tree | passed | An unlimited default created no home. Repeating a saved limit and path preserved inode, change time and unknown fields. A 0644 file became 0600. |
| Power loss and disk exhaustion | Working tree | not_run | Used write limits and injected errors. |

## Next / open issues
Creating a directory and renaming a file on another disk are separate operations.
An interruption after directory creation can still leave an empty directory. No rollback deletes user paths.
