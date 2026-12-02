# Recover log reads after replacement and worker recovery
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Prevent old/new logs from being mixed, skipped or searched using stale line numbers after truncation, replacement or worker recovery.

## Changes
- Add optional source revision/reset metadata and cursor validation to the existing log API. Use the opened file identity and existing recovery events, without another state store.
- Restart stale cursors, preserve read errors and UTF-8/redaction behavior, and retry reads that overlap recovery before returning a retryable conflict.
- CLI explicitly announces replay and retries recovery conflicts while following. Web clears old lines/partial text/search caches/selection, retains the search input, and bounds the replacement window.
- Document replay semantics and the limitations of old servers and untracked manual rewrites.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial file regressions | a820910 + tests | failed (expected) | Six failures for missing source identity/reset handling and lost replacement prefixes; real temporary files. |
| Targeted regressions | working tree | passed | 97 tests: real files, HTTP daemon reads, explicit API/worker replies and injected recovery-generation races. Includes UTF-8/redaction, same-size replacement, in-place recovery, empty/truncated files and CLI retry/replay. |
| Chromium recovery workflow | working tree | passed | Five groups with explicit API/EventSource fixtures; content/partial/search/hash reset, legacy fallback, size-only 48 MiB window check and 320/390/1024 px light/dark layouts. Screenshots reviewed; no page errors or unexpected requests. Initial size-window fixture lacked a stable modern revision; corrected the protocol switch before the replacement. |
| Initial real Docker recovery check | working tree | failed | Fixture requested worker logs before asynchronous dispatch; added polling for the worker Run to exist. No container created in the failed attempt. |
| Real Docker worker recovery | working tree | passed | Two real daemons on one host and one task-owned CPU container; worker restart preserves execution, recovered source exceeds the old cursor, replay includes first/final UTF-8 markers once, SHA-256 matches worker output, synchronization completes and container/lease cleanup is confirmed. |
| First full pnpm verify | working tree | failed | Two existing security API fixtures omitted the new RunService generation method; added explicit stable generation to both test doubles. |
| Final full pnpm verify | working tree | passed | Format, lint, TypeScript, module boundaries, 1838 tests and production builds; 51 opt-in tests skipped. |
| Chromium remote-records regression | working tree | passed | Four existing workflow groups with explicit API/EventSource fixtures: retry, late metrics, partial download and final EOF polling. |
| Two-machine recovery | working tree | not_run | Integration setup uses two daemons on one host. |

## Next / open issues
Older servers only detect shortened sources; in-place manual rewrites without a recovery event can escape detection if they regrow between polls. Next audit: cumulative browser memory and partial-line growth during long-running log streams.
