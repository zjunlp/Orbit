# Honor explicit CLI selection files
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Prevent an explicitly empty file argument from becoming an all-task selection. Open the file selected by the operating system, including paths using a symbolic link followed by a parent component.

## Changes
Distinguish supplied values from omitted options in evaluation, calibration, evidence and trajectory commands. Use the same input path handling for local definitions, plans, task files and adjacent split manifests. Keep output paths and remote paths unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Task selection | before and after | passed | An explicit client double plus real selection logic reproduced selecting all 1,000 tasks for an empty path. Supplied empty paths now fail locally. Omitted and single-task inputs retain their scopes. |
| Evidence | working tree | passed | Real tutorial CLI queries and exports retained all four samples when requested. Empty file names produced no export. |
| Local paths | working tree | passed | The existing reader scenario traversed a symlink followed by a parent component and checked the adjacent manifest. |

## Next / open issues
The daemon's existing empty-list semantics are unchanged.
