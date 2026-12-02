# Bound continuous browser log previews
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Keep long-running log review usable when output continues indefinitely or contains giant unfinished lines, with explicit preview/search limits and access to collected source logs.

## Changes
- Extend existing log processing with text, line-object and single-line limits; retain line numbering, clipped endings, Unicode/ANSI and cross-chunk CR behavior. Copy retained strings so small slices do not pin large chunks.
- Apply the same buffer after initial loading and source recovery. Expose omitted text and search scope, keep download semantics, clamp search selection and preserve paused-follow feedback after eviction.
- Add user guidance and browser/stream-processing checks.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial Chromium reproduction | 6892d40 + fixture | failed (expected) | A 3 MiB unfinished line retained 3,145,753 displayed characters. Explicit API/EventSource fixture. |
| Log processing regressions | working tree | passed | 21 tests including 9 new cases: continuous partial/complete text, large batches, empty lines, shared budget, CR/ANSI, Unicode/BOM, source-window clipping and reset. |
| First Chromium memory check | working tree | failed | Content/heap checks passed; the new preview callout inherited a horizontal flex layout and overflowed on mobile. Changed this callout to block layout. |
| Chromium continuous-output check | working tree | passed | Explicit byte-faithful API replies: 3 MiB split line, search/numbering, 72 MiB subsequent output, paused follow and responsive light/dark layouts. Collected JS heap stayed about 13.6–13.8 MB across three equal output increments; this is fixture evidence, not a universal whole-browser memory limit. Screenshots reviewed. |
| Chromium recovery/draining regressions | working tree | passed | Five recovery and four remote record workflow groups, with explicit API/EventSource fixtures. |
| Full pnpm verify | working tree | passed | Format, lint, TypeScript, module boundaries, 1847 tests and production builds; 51 opt-in tests skipped. |
| Real Docker/GPU execution | working tree | not_run | This change only affects browser text buffering and presentation; no executor or scheduler changes. |

## Next / open issues
Downloaded logs retain collected source content; preview search intentionally excludes omitted text. Next audit returns to resource queues and warm-environment admission under concurrent submissions.
