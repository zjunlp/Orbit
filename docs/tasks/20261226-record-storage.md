# Check the selected record disk before reading history or creating files
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep history accessible while a disk is read-only and avoid writing to a replacement directory.

## Changes
Prefer a known local Run to verify existing history. For remote-only history require a known mirror. Recheck directory identity when exporting a folder and remove only the original staging directory on failure. Check access to Run and evaluation destinations without creating them.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Storage tests | working tree | passed | 28 tests with temporary roots, SQLite, loopback requests, switched directories and filesystem permissions. |
| Export recovery | working tree | passed | Read-only staging and a redirected data alias left the destination intact. |

## Next / open issues
Matching a directory confirms the selected storage root. Use a backup to recover missing individual files.
