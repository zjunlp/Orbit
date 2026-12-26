# Reuse ordered history for configuration comparisons
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid sorting the same results for every configuration revision.

## Changes
Use the already loaded Job for current report selection. Sort candidate results once, then group references by Job, revision and method. Preserve explicit parent identity, condition checks, strictly earlier timestamps and tie order. Skip comparing empty overrides when neither Job has per-task settings.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| History equivalence | before and after | passed | Full results matched for 4,541 synthetic results, including explicit parents, missing identities, tied timestamps and changed task conditions. |
| Configuration history | before and after | passed | Median 300 to 51 ms for 1,200 revisions of one method. Two revisions with 5,000 tasks took 53 and 24 ms. |
| Current report | before and after | passed | In-memory SQLite, 300 single-Trial Jobs. Avoided 300 duplicate Job reads, reducing median time from 60 to 45 ms. Checked open, unpublished and cancelled Jobs, old revisions and cached reports. |

## Next / open issues
These are in-memory timings. A history with few comparable results can still require scanning many earlier revisions.
