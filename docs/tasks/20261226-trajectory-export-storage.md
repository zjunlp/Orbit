# Keep trajectory exports on the original disk
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Prevent an interrupted export from publishing an incomplete package or removing unrelated files
when the destination or its staging directory changes.

## Changes
- Hold the destination parent, private staging directory and final reservation open. Verify their
  identities around asynchronous work, publication and rollback.
- Create private files exclusively and write through their descriptors. Check directory and file
  identities and change times before publishing, including media from earlier Runs.
- Close completed files as the export progresses. On failure, remove only verified entries.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Directory replacement | before fix | failed | Both formats reported success on a replacement disk. Cancellation removed an unrelated staging directory. Replaced datasets and earlier media directories also went undetected. |
| Trajectory export | working tree | passed | 33 tests at a soft limit of 64 open files. Includes 128 Runs, cancellation, directory and file swaps, a substituted media link and a destination created during export. |
| Evidence selection, pinning and queries | working tree | passed | 30 tests. Orbit type checking and Biome on both changed files also passed. |
| Physical disconnection | working tree | not_run | Tests used real temporary directories, synthetic trajectories and explicit worker doubles. Directory renames simulated a disk change. |

## Next / open issues
If ownership can no longer be verified, staging is left untouched. Restore the original disk
and inspect any remaining private staging directory before manually removing it.
