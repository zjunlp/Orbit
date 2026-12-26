# Avoid repeated registration digests in catalog reads
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce repeated work when comparing a large local history to a registration.

## Changes
Compute the current registration digest once per filter. While selecting calibration reports, match only calibration Jobs. Preserve full registration and content checks for each relevant snapshot.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Catalog, compatibility and submission | working tree | passed | 141 tests. Independent comparison of 90 generated cases preserved output and calibration read order across settings, content and legacy changes. |
| Manifest listing, SQLite and in-process HTTP | before and after | passed | On 2,000 synthetic Jobs, median catalog time fell from 152 to 89 ms and compatibility from 142 to 92 ms. Empty history changed by less than 0.2 ms. |

## Next / open issues
History is still read from SQLite on each request.
