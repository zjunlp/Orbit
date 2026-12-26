# Schedule window and timeline reads
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid reading irrelevant events and report entries. Distinguish candidates in timing profiles.

## Changes
Skip event and Trial reads for Runs released before or at the window start. Keep the scan limit and event fallback for older records. Reuse the latest report summary for timelines and hide the previous revision while a Trial is being rescored. Show candidate labels when grouping by candidate.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Window | before and after | passed | In a synthetic SQLite history of 2,048 Runs, a recent window needed 35 event and 35 Trial queries, down from 2,048 each. Fourteen exports of a Docker tutorial matched byte for byte. |
| Timeline | before and after | passed | Preserved published results and unknown delivery status. Rescoring hid the stale revision. Compared 144 state combinations and exercised revision order and rollback with 263 revisions. |
| CLI | working tree | passed | A real tutorial timeline distinguished empty and oracle. Default output and JSON matched with and without version metadata. |

## Next / open issues
A time window still scans all Run headers and documents. The optimization targets narrow windows.
