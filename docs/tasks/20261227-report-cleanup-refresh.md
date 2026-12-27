# Refresh reports and resource measurements after repair or consolidation
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Show new reports and measured resources when a repair or consolidation keeps the same number of completed Trials.

## Changes
- Track unresolved cleanup by Trial and status during the existing progress count.
- Refresh the report index and timeline when that information changes. Keep a pinned verdict unchanged.
- Count archived scorings when a retry replaces a previously rescored Trial.
- Refresh an expanded usage panel when its retained Agent solves change. Share Agent classification with the daemon and preserve search and page state.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Cleanup repair | before | failed | Trial cleanup changed to done. The workbench still showed the prior report and delivery warning after two polls. |
| Progress tests | working tree | passed | Pending, failed, repaired and exchanged statuses are distinguishable. |
| Chrome with synthetic API | working tree | passed | One report index refresh discovered the backfill. The old revision stayed pinned and subsequent polls avoided duplicate index reads. |
| Consolidation | before | failed | After a retry, the panel still showed one solve and its sizing advice. Archiving a prior rescore could also hide the new report. |
| Consolidation | working tree | passed | Chrome showed the new revision and both synthetic solves, including the 7 GiB peak. An older response did not replace the new data. Scoring alone and a closed panel caused no extra usage reads. |

## Next / open issues
The workbench uses its existing polling intervals.
