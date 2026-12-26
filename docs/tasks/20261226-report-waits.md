# Wait for adopted Runs without rebuilding the report
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep the daemon responsive when one Run still awaits cleanup in a large evaluation.

## Changes
- While blocked, read one current Trial and its adopted solve and verifier. A hint from
  the last verdict also avoids building the first unusable report. Discard stale hints
  on a completed scan and clear them on stop.
- Always check the whole Job before committing a revision. Missing or failed cleanup
  still produces a non-deliverable report. No changes to the wire format or database.
- Validate and retain the Run fields needed by reports and comparisons. Keep token costs,
  timestamps, trajectory details and feedback references independent of launch settings.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Idle publisher | before and after | passed | Synthetic remote cancellation, SQLite, 20,000 past Jobs, 2,500 Trials. Five polls read 24,995 full Runs then five projections. Median time fell from 264 to under 1 ms. Confirming cleanup produced exactly one revision. |
| Full report | working tree | passed | Paired reads of 5,000 Runs with 4 KiB arguments. Median generation time over seven warm rounds fell from 242 to 142 ms. Additional live JS heap at the last read after GC fell from 27.5 to 1.8 MiB. Report data matched. |
| Cleanup, report and comparison | working tree | passed | Four regression checks first failed on repeated reads. Both report suites passed 38 tests. Included a changed verifier, stale Trial state, historical attempts, missing costs and legacy fields. |

## Next / open issues
Measurements use local storage. The worker messages were simulated. A newly ready revision
still requires all adopted results, and SQLite still stores the complete Run document.
