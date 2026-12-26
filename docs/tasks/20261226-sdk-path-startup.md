# Load only the requested local CLI command
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Find the installed SDK without loading unrelated commands or adding work to configuration reads.

## Changes
Use the existing SDK and configuration registrations independently for their direct invocations. Keep the full command tree for all other entry points.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI comparisons | working tree | passed | 17 cases in each of the source and built CLIs. Independent review also covered missing SDK files and invalid home settings. |
| Startup | before and after | passed | Median built sdk-path time fell from 340 ms to 101 ms over nine interleaved reads. No extra project modules were loaded by config. |
| Focused tests | working tree | passed | 62 CLI, storage and SDK path tests. |

## Next / open issues
Timings depend on host load.
