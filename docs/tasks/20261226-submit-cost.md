# Reduce repeated work during evaluation submission
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep large task selections and pinned submissions responsive without changing admission decisions.

## Changes
Look up selected tasks, prompt digests and method limits through one index of the adapter's unique task IDs. Check requested daemon capabilities against a single health response per `bench run`. Leave ordinary unpinned runs free of feature probes.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| BenchService.check | before and after | passed | With SQLite and a synthetic Python adapter, median time for 15,000 tasks over three checks fell from 2,804 to 177 ms. Task digests and first errors matched. |
| CLI request comparison | before and after | passed | A fetch double covered 32 combinations of requested and advertised features. Errors and payloads matched. Three simultaneous requirements used one feature read. |
| CLI and Harbor | working tree | passed | 69 tests including real Harbor 0.27.0 result models. |

## Next / open issues
No external Harbor Trial was started.
