# Drain final remote records before closing synchronization
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Prevent final remote logs/metrics from being truncated by the per-pass transfer budget, and show collecting versus complete records in CLI/Web without delaying confirmed resource release.

## Changes
- Keep the existing sync open until both files are caught up; retain bounded passes, resume by local byte offset, and consume recovery resets before fallible transfers.
- Apply execution/cleanup evidence independently of record transfer failures; keep pending records recoverable after worker removal.
- Validate worker byte ranges, send only actual bytes read, distinguish missing/empty files and preserve read errors.
- Project existing sync state into Run reads/events without duplicate persistence; gate log EOF and CLI follow, continue Web refresh after execution, and explain partial downloads/deletion availability.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial regressions | 7ed7ab7 + tests | failed (expected) | Five failures: final log/metric backlog, no-progress EOF, cleanup hidden by transfer failure and missing sync projection. Real Store/RunService, explicit worker replies. |
| Targeted regressions | working tree | passed | 18 record/CLI tests plus 16 existing cleanup/daemon tests; explicit worker/API replies. Validates bounded passes, retry offsets, event deduplication, range errors, EOF and CLI backoff. |
| Real Docker final drain | working tree | passed | Two daemons on this host, one task-owned CPU Run: 65 MiB log, pending after 64 MiB pass, primary restart/offset resume, equal SHA-256, exact metric bytes, final UTF-8 marker/EOF, one execution, confirmed container removal and lease release. Cached image, no GPU/model/external network. |
| Chromium records workflow | working tree | passed | Four groups with explicit API/EventSource fixtures: initial/later failure retry, empty terminal polls, final metrics transition, EOF stop, partial downloads/deletion and 320/390/1024 px light/dark layouts. Screenshots reviewed; no page errors/unexpected requests. |
| First full pnpm verify | working tree | failed | Two existing assertions expected the removed CLI state poll and a remote Run without sync projection; fixture expectations updated to the new contract. |
| Final full pnpm verify | working tree | passed | Captured command exit 0: format, lint, types, boundaries, 1823 tests and production builds; 50 opt-in checks skipped. |
| Chromium cleanup regression | working tree | passed | Five existing cleanup/cancellation groups; explicit API replies. |
| Two-machine transfer | working tree | not_run | Real Docker coverage is two daemons on one host. |

## Next / open issues
Previously closed sync rows are not retroactively repaired; missing worker files retain available local evidence. Next audit: browser log windows when worker recovery replaces or truncates the source during viewing.
