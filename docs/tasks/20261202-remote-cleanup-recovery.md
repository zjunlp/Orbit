# Retain remote reservations until cleanup is confirmed
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Prevent worker removal or a missing remote Run from falsely freeing resources, and let users follow cancellation and cleanup recovery through CLI/Web.

## Changes
- Keep unconfirmed remote cleanup and active reservations after lost contact; reuse existing sync rows for original-worker recovery and preserve recorded lost outcomes.
- Require worker cleanup evidence before releasing predicted leases, including absent or prematurely released worker lease reports.
- Persist remote cancellation on the Run and existing sync row together, including requests for lost execution; surface waiting/retry and incomplete evidence in CLI/Web.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial regressions | e2a508a + tests | failed (expected) | Five failures reproduced worker removal, missing execution, premature predicted release and cancellation of lost execution. Real Store/RunService with explicit worker replies. |
| Cleanup/lease consistency regression | working tree before final normalization | failed (expected) | Confirmed cleanup with a lagging active lease produced contradictory state; normalization now follows cleanup evidence. |
| Targeted cluster suite | working tree | passed | 36 tests, including contradictory lease/cleanup reports, stale replies, cancellation deduplication and removal during dispatch. Explicit Docker/worker doubles. |
| Real Docker recovery | working tree | passed | Two daemons on this host, one task-owned CPU container: continued execution after worker removal, retained reservation/cancel intent across primary restart, original-worker rejoin, cancelled worker execution, confirmed removal/release and no duplicate Run. Cached image; no GPU/model/external network. |
| Chromium recovery workflow | working tree | passed | Five groups using explicit API replies: retained resources/incomplete evidence, retry/pending remote cancellation, retained local cancellation retry, reload and confirmed cleanup; 320/390/1024 px light/dark layouts; no page errors or unexpected writes. Screenshots reviewed. |
| Full pnpm verify | working tree | passed | Final exit 0: format, lint, types, boundaries, 1805 tests and production builds; 49 opt-in checks skipped. |
| Two-machine recovery | working tree | not_run | Real Docker coverage uses two daemons on one host; independent network/filesystem behavior remains unverified. |

## Next / open issues
Permanently missing worker state remains unconfirmed; no force release or rewrite of old lost records is introduced. Next audit: verify final remote log/metric draining before synchronization closes.
