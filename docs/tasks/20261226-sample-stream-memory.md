# Release completed SDK evidence pages before reading more
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Limit retained data when iterating over large inline evidence.

## Changes
Drop the consumed page after extracting its cursor. Samples the caller keeps remain available.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SDK tests | working tree | passed | 91 tests and a five-page lifetime check including an empty page. |
| CLI and local HTTP | before and after | passed | 48 synthetic 1 MiB feedback records from SQLite. Three page requests, same order and bytes. Peak Python process memory fell from about 88 MiB to 70 MiB. |

## Next / open issues
Callers collecting all samples in memory still retain their own copies.
