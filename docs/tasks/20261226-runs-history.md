# Browsing long Run histories
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make large Run lists usable while loading and after a failed page, and keep selected records and live updates consistent across pages.

## Changes
- Show the first downloaded page on cold start. If a later request fails, retain the records already read and the selection URL. Enable grouping and selection once a complete snapshot exists. A failed refresh keeps the previous complete snapshot.
- Show 50 list rows per page and 50 Trials per expanded evaluation page. Exact Run ID matches appear first with a direct link. Keyboard navigation crosses pages. Cancel and delete confirmations distinguish filtered selections from selections on other pages.
- Continue receiving live events while hidden. With desktop notifications off, defer repeated reconnect snapshots until the tab returns. With notifications on, keep group counts current on reconnect.
- Apply each event immediately to the shared store, individual Run subscriptions and notifications. Batch list updates on a 16 ms timer. Deletion and disconnect flush pending changes. Closing the workspace cancels pagination and retries and ignores stale callbacks.
- Fetch Job metadata in the flat list only for searches, type filters and selections. Manual refresh indexes the returned Run list so a newly arrived Job is searchable after one refresh.
- Update the evaluation search URL immediately. Wait for a 220 ms pause in typing before reading the result, or submit on Enter. Clearing the search and navigating the history cancel superseded reads.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium offline production comparison | before and after pagination | passed | With 2,001 synthetic Runs, DOM nodes fell from 52,291 to 1,611. Three row hover events took 470–531 ms to reach the second frame before and 26–32 ms after. These are observations from one local comparison. |
| Chromium simulated network recovery | working tree | passed | After a second-page 503, 50 accessible Run links remained instead of none. Three hidden reconnects issued zero list requests instead of nine. Returning to the foreground fetched the three pages once. |
| Web build, typecheck, focused Biome and Vitest | working tree | passed | 50 tests in six files, including live events during partial reads, notification handling, polling, recovery and cleanup during pagination. |
| Chromium production stream comparison | before and after batching | passed | For 40 simulated off-page Run updates among 2,001 records with a microtask between events, full sorts dropped from 40 to one and date/time formatting calls from 6,080 to 152. Dispatch took 603 ms before and 18 ms after in one local comparison. Chromium recorded a 630 ms long task before and none after. |
| Production Chromium request comparison | working tree | passed | With 2,001 Runs and one 5,000-sample Job, opening the flat list and waiting one poll produced zero Job reads, down from two. Typing `synthetic` at 95 ms intervals produced one search request, down from nine. Uncompressed synthetic JSON fell from 13,716,693 to 1,524,077 bytes. |
| `test:browser:evaluation-list` | working tree | passed | Isolated Chromium covered pending search cancellation, Enter, Back, Forward, comparison selection and stale pagination responses. |
| `test:browser:runs-workspace` | working tree | passed | Isolated Chromium with simulated HTTP and SSE covered 201 Jobs, 350 Trials, 2,001 Runs, shared ID prefixes, retry, keyboard navigation, cross-page selection, cancellation and deletion scope, and 320 px width. A burst of 40 changes to a selected Run updated its label once and preserved selection. |
| `test:browser:run-reads`, `log-recovery`, `remote-records` | working tree | passed | Chromium fixtures covered detail and comparison streams, cancellation, deletion, late responses and log updates through remote sync completion. |
| Live remote workloads | working tree | not_run | The measurements and browser regression use synthetic fixtures. |

## Next / open issues
The workspace still reads full Run history for global search, selection and group membership. Evaluation pages retain their four-second refresh interval and receive full Job specifications. Expanding a Job reads its Trial data before paging the display.
