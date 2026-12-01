# Retain metrics through refresh failures and record collection
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Keep experiment monitoring usable and honest when metric reads fail or remote records arrive after execution ends. Restore data without resetting the selected view.

## Changes
- Overview/Metrics distinguish unavailable from empty data, retain the last successful values and charts with receipt time, and provide busy/retry feedback. Filters and chart options survive refresh; unmatched filters have a distinct empty message.
- Comparison uses the existing cancellable, visibility-aware async loader with at most six reads. Its loader receives the previous result only for the same identity, retaining failed Run values without another cache. Coverage, errors and affected rows make partial/stale charts and averages explicit; same-name legends include Run IDs.
- Cleanup and remote-record states keep polling alive after execution; completion and stream connection changes refresh metrics. Navigation cancels active consumers and stops queued reads; late results stay ignored when transport disregards cancellation.
- The overview's metric table scrolls within its mobile card, including keyboard access, instead of widening the page.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Comparison reproduction | 1646e70 + browser fixture | failed (expected) | An HTTP 503 removed a previously displayed comparison value after a state-triggered refresh. Same-name legend keys also conflicted. Real Chromium with explicit API/SSE fixtures. |
| Initial static checks | working tree | failed | Node markup tests initially lacked router/browser globals; added explicit routing/chart doubles. The scroll wrapper needed the existing semantic, keyboard-scroll lint pattern. Browser rendering remains checked separately. |
| Targeted regression | working tree | passed | 23 tests: metric empty/error/stale/busy semantics, polling, tokens and shared Run store. Static chart/router doubles explicit. |
| Metrics browser | working tree | passed | 12 groups: retained values/retry, genuine emptiness, remote collection/final refresh, detail/comparison navigation with honored/ignored abort, reconnect, hidden-tab polling and bounded/aborted queues. API/SSE and visibility fixtures; no experiment execution. |
| Mobile overview reproduction | working tree | failed (expected) | Actual values and sparklines exceeded the 320 px card. Fixed with a local, keyboard-scrollable table region. |
| Final mobile layout | working tree | passed | Overview at 320/390 px, keyboard horizontal scrolling, detail and comparison recovery panels at 320/390/1024 px in light/dark themes; representative screenshots reviewed. |
| Related browsers | working tree | passed | 30 existing groups: 12 Trial/conversation/async, four Notes, four remote-record and ten Run-read groups. Real Chromium with synthetic API/stream data. |
| Full pnpm verify | working tree | passed | Exit 0: format/lint, types, boundaries, Python syntax, 1,897 tests (49 scripts + 1,465 Orbit + 383 Web), 53 skips and Web/CLI builds. Existing size/bundler warnings remain. |
| Real Docker/GPU/Agent experiment | working tree | not_run | This change only affects Web reads/presentation; no execution, scheduling or auth path changed. It does not establish model or evolution outcomes. |

## Next / open issues
Next audit: malformed metric-file diagnostics and large-file behavior. Retained values are historical evidence, not newly read data; no server revision or metric-ingestion contract changes.
