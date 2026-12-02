# Bounded metric reading and actionable diagnostics
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Keep large or partially written metric files from exhausting reader memory or misleading experiment review; surface useful diagnostics in CLI and Web.

## Changes
- Read one verified regular-file descriptor through its initial extent, with cancellation, bounded line buffers and explicit read failures. Defer collecting tails; accept a sealed final JSON object. Skip malformed/non-finite-step/oversized lines with at most five line/reason samples, without exposing raw text.
- Online sampling retains first/latest points with 5,000 points per series and 100,000 in total; at most 1,000 keys. Add optional full-count/extrema metadata plus numeric-value omission diagnostics. Latest values and statistics cover all accepted points; sampled curves may omit spikes. No new cache or state path.
- HTTP and typed client carry compatible optional diagnostics; CLI text explains them and `show --json` keeps its metrics summary with a compact `metricsRead` addition. Web Overview/Metrics/Compare distinguish invalid/pending data from empty records, show diagnostics and preserve retry behavior. Full statistics use original counts/extrema.
- Metric tables scroll locally by keyboard; shared chart grids fit narrow viewports and long names wrap.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Reader reproduction | e6379c5 / working tree | passed | Real temporary files show the old reader counted an unfinished tail as invalid, returned non-finite step data rejected by the shared schema, and hid ENOTDIR as empty metrics; all three corrected. |
| Targeted parser/API/client/CLI | working tree | passed | 82 tests including real files, source append/truncate/cancel and descriptor closure, sample/global bounds, omission limits and legacy decoding. HTTP/typed client use a real local daemon; collection-state and CLI facade fixtures explicit. |
| Web markup regression | working tree | passed | Eight tests cover genuine emptiness, load failures, stale values, invalid-only files, pending tails and full-data sampled statistics; chart/router doubles explicit. |
| Initial static check | working tree | failed | Removed an unused import and split an assignment expression; subsequent `pnpm check` passed. |
| Mobile chart reproduction | working tree before CSS fix | failed (expected) | Real Chromium confirmed the prior 420 px minimum chart exceeded a 320 px viewport. |
| Final metrics browser | working tree | passed | 16 groups cover diagnostics/recovery, pending tails, full statistics, existing stale/error/record/reconnect/navigation cases and bounded cancelled queues. Detail/comparison charts and keyboard-scrolling tables checked at 320/390 px; diagnostic panels at 320/390/1024 px, light/dark. Screenshots reviewed; API/SSE fixtures, no experiment execution. |
| Bounded large-file check | working tree | passed | A separate Node process with a 64 MiB heap limit read 250,001 synthetic rows / 4,000,016 numeric values, retaining 62,528 plotted points with exact counts/latest/extrema. One run: ~3.0 s, ~160 MiB maximum RSS; a development check, not a comparative performance study or an RSS guarantee. |
| Full pnpm verify | working tree | passed | Exit 0: format/lint, types, boundaries, Python syntax, 1,920 tests (49 scripts + 1,485 Orbit + 386 Web), 53 skips and Web/CLI builds. Existing size/bundler warnings remain. |
| Real Docker/GPU/Agent experiment | working tree | not_run | No execution, scheduling, GPU or Agent-auth behavior changed in this iteration. File/HTTP/browser checks cover the touched read paths. |

## Next / open issues
Next audit: large comparison curve alignment and rendering many metric charts. Reads still scan the initial file extent; arbitrary in-place rewrites are not atomic snapshots.
