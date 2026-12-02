# Bounded metric charts and independent comparison curves
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Keep large metric sets and differently sampled Runs usable without dropping comparison curves or falsifying shared-step values.

## Changes
- Detail and comparison mount at most 12 metric charts per page, with matching statistics and first/previous/next/last controls. Filtering and selection changes reset the page; failed refreshes retain it and shrinking results clamp to an available page.
- Replace cross-series null padding with the installed uPlot faceted mode; retain all accepted points, original-order EMA and last observations for repeated steps. A shared step index supports exact-step hover without allocating dense columns. Raw/smoothed identity no longer depends on a label suffix.
- The existing Chart wrapper supplies independent-series hover, synchronized cursors and visible-window Y fitting after uPlot's scale commit. Refreshes update mounted plots and retain zoom; unmounts cancel pending fitting and destroy plots. No library upgrade or execution-path change.
- Basis: [official data-mode documentation](https://leeoniya.github.io/uPlot/docs/data-modes.html) plus installed uPlot 1.6.32 source and real Chromium probes. Type compatibility is localized because its bundled declaration only describes aligned data.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Sparse comparison reproduction | 23c33d8 + browser instrumentation | failed (expected) | Forty synthetic Runs / 200,000 observations with smoothing allocated 16,200,000 plot-array cells. Actual uPlot renderer, API/SSE fixtures. |
| Many-metric reproduction | 23c33d8 + browser fixture | failed (expected) | A 240-metric Run mounted all 240 plots. |
| uPlot integration probe | installed library | passed | Native faceted lines and hover indices work. Initial fitting inside setScale hooks was ineffective; a deferred update correctly fitted visible Y. |
| Initial static checks | working tree | failed | Renamed a restricted test variable and handled nullable uPlot range results; subsequent Web typecheck passed. |
| Targeted tests | working tree | passed | 14 tests cover normalization, duplicate steps, raw/smoothed/faint curves, sparse storage bounds, exact visible hover, linear/log range and existing metric diagnostics. |
| Metrics browser | working tree | passed | 19 groups: detail/comparison paging, filter/reset/retained pages, sparse curves and the existing 16 diagnostics/recovery/navigation/collection cases. Actual renderer observed through test-only instrumentation; API/SSE fixtures. |
| Interactive chart browser | working tree | passed | Actual pointer hover including a legitimate `(raw)` name, synchronized charts, drag zoom, retained instance/zoom with refreshed Y data, reset, smoothing, log/theme changes, empty series and full destruction on navigation. |
| Sparse hover browser | working tree | passed | Different recorded step grids show only the exact selected-step value; the other Run remains absent. Actual pointer and uPlot cursor indices checked. |
| Run isolation browser | working tree | passed | An existing router key already remounts Run detail. New regression confirms old charts disappear during the next Run’s delayed/failed read and retry starts on page one; no redundant source fix. |
| Mobile pager follow-up | working tree | passed | Final page-counter wrapping checked at 320/390 px after typography adjustment; screenshots reviewed. |
| Episode chart probe | working tree | passed | Real Chromium with the existing saved-episode fixture (cameras omitted): hover selects samples, state/action values follow, channel switching remains interactive and unmount removes the plot. |
| Pressure comparison | working tree | passed | Same synthetic scenarios retained 80 raw/smoothed curves in 800,001 plot-array cells; 240 metrics mounted 12 plots. Single browser observations: sparse heap reading ~214 MB → ~60 MB and elapsed ~3.7 s → ~1.9 s; many-metric detail ~3.2 s → ~1.6 s. Development evidence, not a repeated benchmark or process-memory guarantee. |
| Full pnpm verify | working tree | passed | Format/lint, types, boundaries, Python syntax, 1,926 tests (49 scripts + 1,485 Orbit + 392 Web), 53 existing skips, Web and CLI builds. |
| Real Docker/GPU/Agent experiment | working tree | not_run | Only Web data preparation/rendering changed. |

## Next / open issues
Group mean availability for non-overlapping recorded steps remains a separate review item. Browser fixtures are development checks; no experiment-quality or formal benchmark-order claim.
