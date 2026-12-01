# Bind scenario calibration to its version and preserve order evidence drafts
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Keep calibration tied to the scenario the user reviewed, recover interrupted calibration requests without duplicate execution, and retain benchmark-order evidence drafts across navigation.

## Changes
- Bind calibration admission and displayed results to the expected frozen scenario version.
- Reuse existing BenchJob submission identity and lookup for scenario calibration retries.
- Preserve evidence selections and cost references per plan, chain, stage, endpoint and correction; revalidate selections before acceptance.
- Keep late responses and optional storage failures from clearing newer work or displaying another version's success.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Full `pnpm verify` | this change | passed | 1616 tests passed, 41 opt-in tests skipped; format, lint, types, boundaries and build passed. |
| Targeted backend and Web checks | this change | passed | HTTP/SQLite restart, version mismatch, request-domain conflicts, CLI guards and scoped browser drafts; execution and image resolution explicitly faked in unit fixtures. |
| Chromium evidence drafts | this change | passed | 28 checks with synthetic API responses: switching, refresh, missing records, scope isolation, late responses, StrictMode cleanup and storage failures. |
| Chromium scenario recovery | this change | passed | 16 checks with synthetic API responses plus 3 registration regressions; one runner was interrupted after assertions (exit 143, cause unknown), final standalone rerun exited 0 without code changes. Mobile light/dark views inspected. |
| Real Docker scenario calibration and restart | this change | passed | One private fixture with 18 solve/verify/rescore Runs; concurrent requests create one Job, restart retains its version, changed registration rejects new stale requests, cleanup/lease release confirmed; no model calls. |
| Cross-review and skill validation | this change | passed | Backend and both Web flows independently reviewed; quota failure cannot silently restore stale costs, observed Jobs never reopen retry; Orbit benchmark skill validates. |

## Next / open issues
A calibration request remains recoverable while its Job is retained. Restored browser drafts are inputs, not accepted evidence. Formal RSI effectiveness and benchmark-order effects still require independent experiments.
