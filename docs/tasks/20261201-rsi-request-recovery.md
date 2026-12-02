# Recover saved candidates and uncertain evaluation submissions
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Let users recover captured candidates and safely retry an evaluation request whose result was interrupted, using existing Orbit records.

## Changes
- Retain candidate receipts in existing Run events and verify an existing export directory without copying or executing it again.
- Provide Web history and recovery alongside candidate capture.
- Add optional evaluation request identities to existing BenchJobs; merge matching concurrent/retried requests and reject changed content under the same identity.
- Preserve uncertain Web submission identity across navigation and refresh, with exact lookup and retry of the original request only.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Full `pnpm verify` | this change | passed | 1576 tests passed, 41 opt-in tests skipped; format, lint, types, boundaries and build passed. |
| Candidate recovery Chromium | this change | passed | 8 checks with synthetic API responses: lost response, history, legacy recovery, exact paths, drift, blocked storage, history failure and late response; mobile light/dark screenshots inspected. |
| Submission and task-file Chromium | this change | passed | 22 candidate/submission and 9 task-file checks with synthetic API responses; frozen retries, storage failures, deleted Job and late responses. |
| Real filesystem / HTTP / SQLite persistence | this change | passed | Loopback admission, daemon reopen, concurrent same/different requests and unique-index migration; fake Agent-version checks and execution disabled explicitly. |
| Real Docker | this change | passed | 2 warm export/recovery checks and 1 native CLI bundle-install/submission-restart check; private labelled resources, independent verifier, cleanup and released leases checked; no model inference. |
| Skill validation and cross-review | this change | passed | Updated Orbit skill validates; backend/Web reviewed independently; exact captured paths preserve trailing spaces. |

## Next / open issues
Request identity is retained with its Job; explicit deletion or consolidation that removes that Job ends the recovery guarantee. A missing lookup result does not establish that an earlier request never reached the daemon. Formal RSI effectiveness remains unverified.
