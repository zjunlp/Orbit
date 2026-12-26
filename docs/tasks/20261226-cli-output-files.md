# Save CLI exports at the requested location
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Save a reusable evaluation configuration or one artifact under the exact local path the user supplied.

## Changes
Parse both output options before connecting to the daemon. Expand a leading home shortcut and let the filesystem traverse symbolic links. A request for an empty file name fails locally. Omitting the option still streams to stdout. Preserve exclusive creation for artifacts.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and CPU tutorial records | before and after | passed | Tested a quoted home path, literal tilde directory and a symlink followed by a parent component. Each saved config passed rerun --check. Repeated artifact saves refused to overwrite, with identical bytes on disk. |
| Empty file name | working tree | passed | A client double saw no connection, history reads or artifact downloads. No output was sent to stdout. |

## Next / open issues
The configuration export keeps its existing overwrite behavior.
