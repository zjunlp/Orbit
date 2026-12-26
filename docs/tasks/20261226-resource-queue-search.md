# Reuse the Run index for resource queue searches
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce typing delays while searching long queues by Run or blocking owner.

## Changes
Read the existing Run map directly. Test fields only until a match and retain each original queue position through filtering. Worker queues remain unnumbered.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Web checks | working tree | passed | 26 unit tests, type and production builds, browser GPU views and queue diagnostics passed. |
| Chromium production build | before and after | passed | With 6004 synthetic entries a ten-character search took 118 to 84 ms of synchronous processing. Original positions and request counts matched. |
| Independent comparison | working tree | passed | 2520 cases covered stale and missing metadata, worker views, blockers, pagination and filtered positions. |

## Next / open issues
Browser timings use synthetic data and exclude server latency.
