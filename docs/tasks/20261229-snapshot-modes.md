# Preserve executable bits in workspace patches
branch: fix/orbit-review-regressions · status: completed · updated: 2026-12-29

## Goal
Make patches reproduce the copied workspace when the repository sets `core.filemode=false`.

## Changes
Read file modes in the temporary Git index and leave the source configuration intact.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Snapshot tests | working tree | passed | Real temporary Git repositories. A clean executable gave an empty patch. Applying the changed patch reproduced both a removed and a new executable bit. |

## Next / open issues
Validated on a filesystem that supports POSIX mode changes.
