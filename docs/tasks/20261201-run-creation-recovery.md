# Recover uncertain environment creation without duplicate Runs
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Let users recover a warm environment whose creation response was interrupted, without creating another Run or container for the same request.

## Changes
- Accept an optional keyed submission envelope on the existing Run API; preserve legacy unkeyed submissions and fail closed on older daemons. CLI supports exact request lookup and explicit creation UUIDs.
- Bind request identity and payload digest to the existing Run, with exact lookup, concurrent/restart recovery and conflict rejection.
- Freeze the actual Web request before submission; refresh only looks up the result, and explicit retries retain the original input and folder.
- Preserve current form/navigation choices and expose observed Run identities even when response verification fails. A page-lifetime observed-ID guard prevents pending requests from restarting a known Run after component remounts or optional-storage failures.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| HTTP / SQLite / CLI / cluster | working tree | passed | 145 focused checks cover identity, concurrency/restart, compatibility, original-folder semantics, migration and retained primary metadata. |
| Web recovery | working tree | passed | 17 recovery and 11 existing-creation checks in real Chromium with synthetic APIs; 9 focused unit/SSR checks. Covers old daemon rejection, exact-input retry, missing storage, malformed receipts, delayed callbacks and cross-remount observed-ID guards. |
| Real Docker, initial check | working tree | failed | The test polled the generic Run endpoint, which does not refresh warm command receipts. Corrected the test to poll `/warm`; no production change. |
| Real Docker, corrected check | working tree | passed | Lost response, concurrent retries and daemon restart retain one Run/container and one initial command; cleanup confirmed and lease released. |
| Skill validation | working tree | passed | Canonical Orbit skill validates with keyed creation and exact request lookup examples. |
| Real Web / daemon / Docker | working tree | passed | 10 checks through the built app: accepted POST with lost response, workflow changes and refresh recover the same Run with no second POST; warm reuse/cleanup, scenario controls/version handoff, order setup and mobile layout also pass. |
| Cross-review | working tree | passed | Backend/client and Web reviews closed observed-ID replacement and cross-remount pending-request races; full staged review before commit. |
| Full `pnpm verify` | working tree | passed | 1668 tests passed, 42 skipped; formatting, lint, types, boundaries and build passed. |

## Next / open issues
Request identity is retained with its Run; deletion ends the lookup guarantee. A missing lookup does not establish that an earlier request never reached the daemon. No automatic retry, model call or separate execution path is introduced.
