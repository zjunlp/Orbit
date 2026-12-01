# Keep live Run state authoritative across delayed reads
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Keep Run detail, Trial and comparison views reliable when HTTP replies overlap streaming updates, deletion or navigation. Make failed selected-Run reads directly recoverable.

## Changes
- Extend the existing live store with guarded individual reads. Updates, deletion (including uncached IDs) and changed full-list snapshots supersede pending reads; aborted consumers cannot insert late results. Request bookkeeping is transient, with no second Run cache or persistent tombstone ledger.
- Detail and Trial use that store without a stale local fallback. Detail has inline retry for failure/not-found; cancellation replies use the existing expected-snapshot guard.
- Comparison deduplicates selected IDs, retains the 40-Run cap, reads at most six missing Runs concurrently, and shows coverage, per-ID availability and retry while preserving loaded results. Selection changes cancel prior reads; long IDs and controls wrap on mobile.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Browser reproduction | 0e38ceb + browser fixture | failed (expected) | A delayed detail GET restored running state and the Cancel button after a completion SSE event. Real Chromium with explicit API/stream doubles. |
| Store regression | working tree | passed | 13 tests, including individual/list read overlap, stale errors, uncached deletion, abort, retry and existing mutation guards. API/stream doubles explicit. |
| Run reads browser | working tree | passed | Ten groups: detail completion/deletion/retry, comparison completion/deletion/retry, late cancellation, both navigation paths and bounded concurrency. 320/390/1024 px in both themes, with representative screenshots reviewed; API/stream fixtures, no experiment execution. |
| Related Trial and Notes browsers | working tree | passed | 12 existing Trial/conversation groups (including delayed Run cancellation and ignored transport abort) plus four Notes groups. Real Chromium, explicit API/SSE fixtures. |
| Full pnpm verify | working tree | passed | Exit 0: format/lint, types, boundaries, Python syntax, 1,892 tests (49 scripts + 1,465 Orbit + 378 Web), 53 skips and Web/CLI builds. Existing size/bundler warnings remain. |
| Real Docker/GPU/Agent check | working tree | not_run | This change only affects Web reads and presentation; it changes no daemon, resource policy, execution or auth behavior. Prior scheduling checks are recorded separately. |

## Next / open issues
Next audit: metric-read failures and reconnect recovery. This protects observed live updates; it adds no server revision protocol or multi-writer merge semantics.
