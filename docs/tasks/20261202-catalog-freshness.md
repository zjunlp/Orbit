# Reliable benchmark catalog refresh feedback
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Keep successful task-list evidence dated correctly and distinguish catalog reads from adapter task rechecks.

## Changes
- Retain the successful list timestamp after failed attempts; use a separate attempt time in the existing cache for retry backoff.
- Show dated catalog reads, independent retries and explicit task rechecks in Web; abort reads on departure and ignore late replies.
- Display adapter failures and retained-list times beside cached coverage in cards/list views; keep controls readable on narrow screens.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression reproduction | `ba012f0` | passed | New success/failure timestamp case fails as expected; initial-failure retry control passes |
| Focused checks | working tree | passed | 50 service tests and 18 Web catalog/library tests; successful times survive failed refreshes, retry backoff and explicit retries remain effective |
| Intermediate checks | working tree | failed, corrected | Full verification identified one formatting difference in the new service fixture; corrected and checked again. Browser fixture assertions and generated adapter escaping reviewed before real execution |
| Chromium and screenshot review | final working tree | passed | Five explicit HTTP-fixture flows: initial/refresh failures, retained query/comparison selection, distinct read/check failures, pending/late checks and 320px light/dark controls and errors |
| Actual adapter and built Web | final working tree | passed | Isolated daemon and explicit local development adapter: success, real listing-process failure, repeated cached reads and successful manual recheck. API/Web preserve the successful timestamp and expose failure; no Runs, evaluation jobs or leases created |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,043 tests (49 scripts + 1,595 Orbit + 399 Web), 54 conditional skips and production builds |
| New Docker/GPU/model/native benchmark calibration | working tree | not_run | Catalog-cache and display correction; development adapter checks do not establish native benchmark validity |

## Next / open issues
Catalog receipt time and successful adapter-list time are separate facts. Registration and task discovery do not establish resource readiness or calibration.
Continue reviewing cache behavior when registrations change and other Orbit usability gaps.
