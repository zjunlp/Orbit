# Make Agent discovery readable and recoverable
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Make Agent capabilities, credentials and evidence practical to review on narrow screens.
Keep failed catalog/compatibility refreshes visible while preserving the user's selection.

## Changes
- Replace the fixed-width Agent table with responsive cards, readable capability details and complete wrapping install commands. Keep all view tabs visible on narrow screens.
- Add URL-backed search across names/descriptions/profiles/benchmarks and credential/evidence/wired-capability filters; preserve expandable details through refresh and direct reload.
- Add independent refresh/retry, request cancellation and dated retained-data feedback. Initial catalog failure still permits compatibility navigation; successful empty replies replace stale data.
- Preserve existing capability/evidence meanings, sorting, credential instructions and evaluation links. No daemon, auth or experiment execution behavior changes.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Baseline review | `fcd38a0` | passed | Source and real built-Web mobile screenshot show a squeezed Agent-name column and hidden refresh errors |
| Intermediate checks | working tree | failed, corrected | Semantic markup lint and explicit browser-fixture typing errors corrected before browser runs |
| Browser fixtures | final working tree | passed | Seven workflow checks in real Chromium with explicit API replies: independent failures, URL/keyboard/search/filter behavior, held requests, stale-data recovery, selection updates, empty replies and 320/390/1280px light/dark layout; no writes or page errors |
| Real built Web | final working tree | passed | Isolated daemon, actual Agent catalog/search/refresh/direct reload and 320px details; 22 routes/subviews and existing asset-error/navigation checks retained. No API mocks; only intentional slow/failed asset interception |
| Screenshot review | final working tree | passed | Desktop/mobile and both themes reviewed. First real 320px review exposed clipped tabs; wrapping and specific bounds checks added, then both browser suites rerun |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,007 tests (49 scripts + 1,562 Orbit + 396 Web), 54 conditional skips and production builds |
| Real experiments/auth tests | working tree | not_run | Only Web reads and presentation changed; no GPU/Docker/model/auth-test execution was needed or claimed |

## Next / open issues
Continue reviewing resource-sizing guidance and benchmark workflows.
Catalog receipt timestamps describe reads, not new model connectivity checks or additional trial evidence.
