# Load only the configuration command for direct CLI reads
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make local configuration reads responsive without initializing unrelated commands.

## Changes
Use the existing config command registration and load the client only for live storage lookups.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI parity | working tree | passed | 50 read, write and error cases with matching output, exit status and filesystem changes. |
| Local timings | before and after | passed | Across nine interleaved runs of the built CLI, median config --json time fell from 301 ms to 172 ms and config data from 412 ms to 236 ms. |
| Storage and CLI | working tree | passed | 79 tests passed. |

## Next / open issues
Startup timings vary with host load.
