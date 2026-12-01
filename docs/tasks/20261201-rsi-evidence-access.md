# RSI task files, historical evidence and state recovery
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Make frozen benchmark preparation and evidence reuse practical in Web, including long-running projects with large histories.

## Changes
- Add exact frozen task-file preservation and retrieval, then Web generation/import/copy through the existing split and evaluation paths.
- Add lookup by editor Run and gate ID so large evaluation histories cannot hide the required RSI evidence.
- Select the latest calibration for the current scenario version before applying history limits; retain newer running or failed states.
- Keep environment details and command drafts through transient status failures, retain the explicit stop action, and show actual reservation and cleanup states.
- Reject warm development Runs as formal isolated editors; preserve unknown total costs across multiple Agent sessions instead of charging only the latest session. Clear old derived warm token totals while retaining raw evidence. Historical evidence remains immutable, but ineligible warm chains cannot continue or claim complete final comparisons.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | final feature tree | passed | 1,415 tests passed; 38 opt-in tests skipped. CI-listed Python dependencies supplied from a temporary directory. |
| Task-file real daemon/Docker workflow | final feature tree | passed | Generate a frozen partition, execute one empty control, preserve original bytes through independent verification/cleanup, and copy into a second evaluation. All four Runs cleaned and leases released; no model call. |
| Scenario real Docker integration | final feature tree | passed | Latest-calibration lookup, authentication/no-store, unchanged original directory, six control trials, independent grading and confirmed cleanup. |
| Task-file browser workflow | feature tree | passed | Nine Chromium checks with synthetic API: generation/import/copy, exact bytes, refresh, storage quota, late responses, older daemon compatibility and mobile layout. |
| Historical evidence browser workflow | feature tree | passed | Twelve Chromium checks with synthetic API: old IDs beyond recent lists, mismatches, missing records, delayed results, multi-round parent changes and correction provenance. Final historical-warm display protection covered by a separate SSR regression. |
| Scenario history browser workflow | feature tree | passed | Four Chromium checks with synthetic API: stale session, newer failed result, manual refresh and late version response isolation. |
| Environment browser workflow | final UI | passed | Six Chromium checks with synthetic API: expanded history, status refresh, retained drafts/stop action and desktop/mobile light/dark themes. |
| Warm cost and migration regressions | final feature tree | passed | Fifty-eight backend checks cover isolated-editor rejection, unknown costs, historical continuation, cache/rebuild/export and safe SQLite migration; raw session evidence is preserved. |
| Cross-review, types, boundaries and diff checks | final feature tree | passed | Included immutable evidence, original file hashes, transaction callbacks, asynchronous UI and pagination. |
| Real model inference / formal order study | feature tree | not_run | Prior bounded check remains blocked by external workspace routing. This round uses controls and synthetic evidence and makes no model-effect claim. |

## Next / open issues
Continue with step-scoped artifact browsing and independent candidate bundle capture for evaluation. Complete multi-session warm token aggregation and formal order-effect experiments remain separate work. No push, publication or merge was requested.
