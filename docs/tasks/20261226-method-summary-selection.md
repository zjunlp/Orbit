# Read summaries only for methods the page displays
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid aggregating baseline Trials on first opening a catalog or compatibility matrix.

## Changes
Use the same method predicates as each view when selecting Jobs for Trial aggregation. Keep all Jobs for registration matching, totals and capability fallback.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Service comparison | before and after | passed | 1,664 synthetic cases including mixed methods, calibration policies and older CLI Agents. SQLite results also matched across the 1,000 Job cache boundary. |
| Time to read history | before and after | passed | In-memory SQLite with 20 empty-method Jobs of 1,000 Trials and one CLI control. Median of seven interleaved calls with the summary cache cleared each time. Compatibility 120 to 5 ms and catalog 113 to 4 ms. With only CLI history, both remained around 10 ms. |
| Focused verification | working tree | passed | 179 tests across seven suites, types and formatting passed. |

## Next / open issues
Mixed-method Jobs still aggregate all their methods together.
