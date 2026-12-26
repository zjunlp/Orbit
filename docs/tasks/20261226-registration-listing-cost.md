# Skip unused content digests during registration
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid reading every task file when checking a definition or registering a benchmark.

## Changes
Ask the adapter for the same tasks, metrics and capabilities. Leave input pinning to the existing content review for queries and submissions.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and library | working tree | passed | 39 tests and TypeScript passed. Thirty synthetic cases covered adapter errors, repeated names and later content checks. |
| Local daemon and built-in Harbor adapter | working tree | passed | Checked and registered four synthetic tasks. A duplicate registration was rejected and the next info query saw an edited instruction. No evaluation was started. |
| Cold Harbor listings | before and after | passed | For 250 synthetic tasks with in-process HTTP transport, median registration time fell from 885 to 413 ms. Median total time including the next info query fell from 1488 to 1276 ms. |

## Next / open issues
The first info query now reads unchanged content for the first time and can take longer.
