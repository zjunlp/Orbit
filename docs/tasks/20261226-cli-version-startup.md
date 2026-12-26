# Read the installed version without loading all CLI commands
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce the wait when checking a fresh installation.

## Changes
Reuse the existing version module for a standalone --version or -V. Leave other argument lists to the command parser.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Built CLI | before and after | passed | Median of ten interleaved process launches after warmup. 267 to 61 ms for the CLI and 362 to 266 ms for the single-file worker. |
| CLI parity | before and after | passed | Compared output, errors and exit codes for the two version flags and nine additional invocations. Independently checked 28 launches across source and built entry points with an empty home. |

## Next / open issues
Installation time and package manager startup are outside the measurement.
