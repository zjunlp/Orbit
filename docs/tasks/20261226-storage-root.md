# Keep retained records bound to their data directory
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Prevent a missing mount or changed environment from redirecting historical Run IDs to unrelated files.

## Changes

- Save the resolved data root in the existing SQLite database. Check it before migration and
  permission changes. Allow a different location while the database has no Runs or Jobs.
- Preserve older completed evaluations without staging. Refuse new data roots nested under
  Run or Job trees, including aliases. Leave unrelated cache directories alone.
- Keep both roots out of Run, Job and Agent version subtrees. Refuse an empty or relative default home and catch conflicting Run and Job files before database migration.
- Show the saved setting alongside environment overrides. Document [recovery](../guides/local-data.md).
- Check directory identity during dispatch, record reads, submission, consolidation and
  deletion. Pause pending Trials if the data disk changes. Retry when it returns.
- Bind Docker ownership to the physical state root in SQLite v18. While leases from an older
  installation remain active, remember its original home spelling across restarts.
- Resolve the daemon's home before acquiring the lock. Moving a home alias leaves the original
  settings, profiles, endpoint and shutdown handling with the first instance.
- Check the active and saved data roots before configuration writes, including changes to Docker
  concurrency. An unrelated inaccessible old disk still permits a path correction.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Linked home and real volume | before binding | failed | A native process volume survived restart under another spelling despite a released lease. The fixture removed its own volume. |
| Linked home and real volume | working tree | passed | A process created a labelled empty Docker volume via the Orbit shim. The daemon removed the volume and released the lease after restart on the physical home. |
| Legacy ownership | working tree | passed | Checked v16 and v17 migration backups, unchanged legacy label input, refusal of copied active leases and a redirected alias, and return to canonical ownership after release. |
| Real submission and upgrade | working tree | passed | Three CPU Docker checks covered a lost response, manual placement, Warm retirement and preservation of a concurrent ordinary Run. |
| Storage, lifecycle and submission | 7e879065 + changes | passed | 100 checks. Isolated daemon, SQLite, manual Runs, explicit resource fixture and old schema backup. |
| Legacy consolidation and report recovery | 7e879065 + changes | passed | Rechecked old staging layouts and the v15 report migration. |
| Installed upgrade | v0.3.0 → working tree | passed | Real CPU Run from the tag. Wrong disk left v16 untouched. Verified the v18 binding and index, original artifact after upgrade and restart, and integrity of both the live database and v16 backup. |
| Live replacement and recovery | 7e879065 + changes | passed | Temporary directory replacements and links, local HTTP, SQLite, explicit execution doubles. Covered cancellation, retry and Jobs with and without old staging. |
| Root selection | 7e879065 + changes | passed | 109 tests. Checked physical aliases, empty and relative HOME, explicit overrides, offline help, nested state paths and invalid tree types before migration. |
| Live home aliases and config writes | before fix | failed | Three local HTTP cases wrote a synthetic profile into a second home. Both CLI setters created state under a Run directory. |
| Live home aliases and config writes | working tree | passed | 65 tests across storage, daemon ports and private state. Two local HTTP daemons with fixed resource probes checked default, legacy and external layouts, shutdown and restart. CLI tests covered shadowed roots and inaccessible old storage. |

## Next / open issues

For an older database without a recorded path, verify the original mount before the first upgrade.
The binding does not move files or detect arbitrary changes to individual files. Physical hot-unplug was not tested.
