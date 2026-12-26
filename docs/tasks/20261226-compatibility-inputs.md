# Build compatibility from listings and matching history
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep the Agent matrix responsive as the number of tasks and historical Jobs grows.

## Changes
Group Jobs by registration name and compute Agent usage once per registration. Share the catalog rule for matching snapshots and choosing capabilities. Compatibility skips catalog classification, identity and method revision formatting.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Service and catalog equivalence | before and after | passed | 224 synthetic histories including old setups, missing capabilities, retained data and calibration-only history. Matrix values, catalog output and calibration read order matched. |
| Compatibility latency | before and after | passed | Seven interleaved calls per version with an in-memory SQLite store, 12 built-in Agents and synthetic cached listings. Median 427 to 50 ms with 1,000 Jobs and ten listings of 20,000 tagged tasks each. Median 315 to 231 ms with 5,000 Jobs and 25 listings of 100 tasks each. |
| Focused tests | working tree | passed | 144 tests in six suites passed, including task counts for a matching registration. |

## Next / open issues
These timings exclude listing refresh and network latency. The matrix still reads historical summaries for execution evidence.
