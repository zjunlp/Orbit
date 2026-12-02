# Read the useful part of long warm command logs
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Let users inspect the end and earlier windows of a long warm command log directly from the step, while preserving bounded reads, safe output paths and redaction.

## Changes
- Extend the existing warm log endpoint with bounded signed byte offsets and shared log-window metadata; default API behavior keeps the first 64 KiB.
- Reuse safe output-file opening and existing UTF-8/redaction window behavior rather than exposing raw artifacts.
- Show latest output first in Web, with explicit beginning/previous/next/latest controls and readable error recovery; preserve users' scroll position while reading.
- Add equivalent bounded CLI window controls without changing command execution or creating a new log store.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial reproduction | e7f7881 | passed | Real Chromium with synthetic warm API: failure detail after the first 64 KiB cannot be reached by reopening or scrolling the step log. The complete log still exists; current reads are already bounded. |
| Window / HTTP / CLI checks | working tree | passed | 39 focused backend checks cover byte windows, UTF-8, cross-boundary synthetic secrets, live output, safe paths, compatibility and cancellation; a sparse-file test verifies bounded seeking and descriptor closure. Execution is synthetic in these checks. |
| Web workflows | working tree | passed | 4 focused unit checks and 10 real Chromium checks using a synthetic warm API and the production bounded reader. Covers tail visibility, pagination, stale responses, retry, paused reading and both mobile themes. Visual review found resize could hide the final line; after correction the 10 checks and mobile review passed. No Docker or model in this harness. |
| Real Docker | working tree | passed | One real task-owned warm container: long failing command, UTF-8, synthetic secret across a window boundary, tail and continuous pages, reuse, cleanup done, released lease, absent container and readable retained log. No model or real credentials. |
| Full `pnpm verify` | working tree | passed | Format, lint, types, boundaries, tests and build; 1729 passed, 43 conditionally skipped. |
| Real Web integration | working tree | passed | 11 real Chromium/daemon/Docker workflow checks: long failed-command tail and pagination, same-container reuse, recoverable creation, immutable scenario recovery and control calibration, version handoff, order setup and mobile layouts; cleanup confirmed. No model or formal order-effect experiment. |

## Next / open issues
This iteration is complete; further optimization is paused at the user's request. Window offsets describe the original byte stream, not redacted text lengths. This change improves inspection; it does not alter execution, candidate validity or formal benchmark isolation.
