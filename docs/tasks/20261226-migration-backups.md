# Protect SQLite snapshots and recover interrupted upgrades
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Preserve earlier backups and complete upgrades that exceed the usual startup wait.

## Changes
Use a private, versioned SQLite snapshot with a restore check. Verify the destination and SQLite companion files before copying and again before replacement. Retire interrupted copies of that version after publishing a valid backup. The launching CLI extends its wait only for an upgrade reported by the process holding the daemon lock.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Backup collisions | before fix | failed | An earlier backup could supply stale WAL pages or a hot journal to its replacement. |
| SQLite recovery | working tree | passed | Real WAL, hot journal, late file changes, version 16–18 upgrades and repeated SQLite FULL and IOERR_WRITE failures passed in temporary databases. |
| Interrupted copy | working tree | passed | Two interrupted VACUUM operations left only a verified snapshot after retry. Mixed test files covered linked and unrelated groups. Different ownership was simulated. |
| Slow CLI startup | working tree | passed | A controlled 11.83 s validation delay allowed two real clients to share a single migration. An injected schema conflict kept the old version and backup. |
| Storage changes during upgrade | working tree | passed | Real SQLite rollbacks retained version 18 and a verified backup after replacing the data root, runs or bench. A delayed CLI reproduced an invalid path appearing during validation and returned a mount hint. |

## Next / open issues
The CLI can time out after two minutes while the daemon continues. Keep the files in place and consult the daemon log.
