# Close unused worker uploads and check cached code before admission
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Reuse a worker bundle without leaving a producer or extractor running, and refuse stale code.

## Changes

- Cancel unused Node and Web bodies, acquire the input before starting tar, and pass request
  cancellation to the upload pipeline. Guard staging cleanup and publication by directory identity.
- Check directory types on cache probes and uploads. Only a concurrent directory can satisfy a
  destination conflict. Leave existing entries in place.
- Before accepting a new Run, verify each distinct workspace, Dockerfile or Agent tree once.
  Solve inputs keep their existing pin checks. The archive and digest formats are unchanged.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Cluster, placement and remote evaluation suites | 7e879065 + changes | passed | 53 tests with local tar, HTTP handlers, temporary files and SQLite. Transport, resource probes and execution used fixtures. |
| Cache reuse | 7e879065 + changes | passed | Synthetic 32 MiB tree of 512 files. Local median across 200 calls was 0.012 ms for a layout probe and 0.023 ms for a duplicate receive. Median tree verification across five calls was 274 ms. Excludes network time. |
| Code checks | 7e879065 + changes | passed | Biome, Orbit type checking and diff whitespace. |
| Local worker and Docker | 7e879065 + changes | passed | Three CPU checks on separate local daemons, including large records, restart, remote evaluation and cleanup. Multi-host networks were not exercised. |

## Next / open issues

Verification reads code before admission. There is no continuous file monitoring or automatic
eviction of a changed cache entry.
