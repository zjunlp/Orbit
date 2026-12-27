# Keep sample plans out of Agent and benchmark catalog reads
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Keep the daemon responsive while showing evidence from the entire evaluation history.

## Changes
- Share the list query that strips large inputs in SQLite. Keep the content digest for matching registrations.
- Read capabilities and external entrypoints for Agent usage. Keep revisions and methods for benchmark evidence.
- Load the complete records of selected calibrations and retain full plans for method comparisons.
- Count each matching configuration once per Job. Batch the score read for the newest Jobs shown on the catalog. Compatibility still includes older valid Trials.
- Skip Trial reads for a single Agent revision mixed with unversioned empty or oracle baselines. Keep comparisons for explicit parents and potentially different Agent versions.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite service tests | working tree | passed | Retained old evidence behind 10,001 unrelated Jobs. Checked capabilities, external methods, content drift, calibration tasks and full method reads. |
| Differential checks | working tree | passed | Synthetic histories for Agent usage, compatibility and catalog entries matched full reads across ties, changes, rollback and cache limits. |
| Large plans | working tree | passed | Synthetic SQLite history with 60 Jobs of 2,000 samples. Median Agent usage time fell from 706 to 59 ms and benchmark catalog time from 625 to 63 ms. |
| Repeated configurations | working tree | passed | With 40,000 synthetic Trials, median cold reads dropped from 240 to 10 ms for one configuration and 228 to 26 ms for four. All 40 distinct configurations took about 230 ms in both versions. |
| Method history | working tree | passed | For 12 active Jobs with one Agent revision and a baseline, warm reads fell from 12,000 synthetic Trials to zero and from 110 to 4.4 ms. JSON matched in this and five comparison controls. |

## Next / open issues
These measurements exclude Agent discovery, adapter startup and network reads.
