# Count trajectory media and retained versions in Run sizes
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep Run and folder totals accurate when a user imports or rebuilds a trajectory after cleanup.

## Changes
Invalidate the measured size before writing to a finished local Run. Remeasure when the write
settles and ignore an older scan even if it finishes last. Restart retries an interrupted
measurement. Reading a saved trajectory skips this work. Normal completion continues to
measure after cleanup.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Late generation | before fix | failed | A saved size of 2,326 bytes remained after the directory grew to 6,492 bytes. |
| Cleanup and trajectory tests | working tree | passed | 35 tests including delayed scans and a reopened SQLite store. Container cleanup and the HTTP transport in these tests use doubles. |
| Loopback daemon and client | working tree | passed | With synthetic ATIF and a 1 MiB media file the folder and Run matched the directory at 1,048,802 bytes, 2,098,373 after import and 3,147,944 after concurrent rebuilds and restart. Both media versions were present. Deletion left no files or records after a second restart. |
| Orbit types and focused Biome | working tree | passed | TypeScript and changed files. |

## Next / open issues
The size describes the last complete scan. External edits to finished records do not trigger a refresh.
