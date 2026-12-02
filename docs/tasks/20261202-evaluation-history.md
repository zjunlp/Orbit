# Search and page evaluation history
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Find older evaluations without the recent-200 limit and keep browsing stable as records arrive or disappear.

## Changes
- Add bounded cursor pages and pre-pagination search/state filtering to the existing store/service/API; summarize only the returned page and index creation order.
- Preserve the array client, add a page client and CLI search/state/all/page options, with explicit unsupported-history feedback.
- Add 50-row Web pages with URL recovery, retained selections, stale-response protection, bad-link recovery and a usage guide.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression reproduction | `7e5ab2e` | passed | Four corrected cases fail for missing cursors, search beyond the recent window, state filtering and invalid page links |
| Initial fixture/type checks | working tree | failed, corrected | Configuration names must satisfy ProfileName; successful HTTP bodies now parse the shared schema and optional mock results are guarded |
| Backend tests | working tree | passed | 66 service/history checks, then seven expanded history/API/client/CLI cases; includes 205-record traversal, Unicode text, literal punctuation, deleted boundaries, rescore status and old/repeated cursors |
| Types | working tree | passed | Orbit and Web |
| Chromium history/recovery | final working tree | passed | Eight flows with explicit API fixtures: 205-record history, 50-row pages, late replies, invalid/old-server links, retained selections and refresh failures; reviewed 320px light/dark pagination |
| Initial `pnpm verify` | working tree | failed, corrected | Four legacy-database fixtures retained the new index while lowering the schema version; their downgrade setup now removes that index too |
| Final `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,069 tests (49 scripts + 1,620 Orbit + 400 Web), 54 conditional skips and production builds |
| Actual daemon / built Web / CLI | final working tree | passed | Existing tutorial database migrated with a pre-migration backup; page/search/state/cursor reads and CLI all/page modes agree. Built Web recovers an empty history page and retains selection; twelve prior cleaned-up Runs unchanged, zero active leases |
| New experiment execution | working tree | not_run | Historical reads do not need new experiments; synthetic records are explicit fixtures |

## Next / open issues
History is a live query, not a frozen snapshot. Other recent-job pickers keep their existing single-page behavior; compare-selection usability is the next review.
