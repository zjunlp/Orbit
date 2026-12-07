# Web UI design system and layout redesign
branch: feat/web-ui-redesign · status: completed · updated: 2026-12-03

## Goal

Unify the Orbit Web UI under a cohesive modern developer-workbench design system (Linear/Vercel aesthetic across dark and light themes), resolve CSS collisions and visual noise, and fix concrete layout/readability defects across the shell, 9 top-level pages, and detail surfaces without breaking ARIA or test contracts.

## Changes

- **Design system & shell**:
  - Added [`packages/web/src/styles/tokens.css`](../../packages/web/src/styles/tokens.css) with unified charcoal-slate dark and crisp neutral light surfaces, hairline borders, elevation shadows, radius/control-height/content-width scales (`--content-max: 1440px`, `--row: 36px`), imported by `packages/web/src/styles.css`.
  - Widened expanded sidebar to `216px` and grouped footer tool buttons in `App.tsx` so the daemon status label (`Live` / `Offline` / `Connecting`) never truncates.
  - Added custom chevron styling for `select.input`, flattened `.chip`/`.param` visual weight, updated `ReadStatus` to use quiet ghost controls when healthy while retaining full error callouts and ARIA attributes, added an optional `meta` slot to `PageHeader`, and removed conflicting global `.seg`/`.steps`/`.bar` rules and obsolete legacy Overview CSS from `pages/hub.css`.
- **Top-level pages & detail polish**:
  - **Overview**: Unified page header rhythm and moved `Activity on this node` and `Configuration comparisons` above the 6-dimension taxonomy exploration grid.
  - **Benchmarks**: Moved mode navigation (`All benchmarks`, `Local setups`, `Prepare resources`, `Add your own benchmark`) from TopBar into page-level `.subtabs`, merged search + local-setup filter onto one toolbar row, and compacted the 6-dimension filter bar so benchmark cards appear above the fold. Updated two browser test assertions (`page-loading.ts`, `catalog-recovery.ts`) for the unified `"Benchmarks"` heading.
  - **Runs**: Added a persistent collapsible `Folders` sidebar toggle in `Runs.tsx`/`Toolbar.tsx`, rebalanced `.runs-table` column widths, and replaced bordered chips inside title cells with subtle inline metadata tags.
  - **Evaluations**: Simplified `.evaluation-read-status` from two heavy bordered boxes into a single quiet strip.
  - **Resources**: Changed `.stats` to a balanced 3-column grid (2×3 on desktop), allowed stat labels to wrap instead of truncating with ellipsis, grouped `Environment preparation`, `CPU capacity` and `Memory capacity` into a 3-column `.resource-capacity-grid`, and fixed `.gpu-request-guide > summary` flex chevron alignment.
  - **Agents, Configurations, Evolution, Settings & detail views**: Aligned Configurations TopBar button sizes (`btn sm`), quieted Agents refresh bar, compacted Evolution workflow switcher, moved Settings' `Agents` shortcut to TopBar, and polished `run-head`, `workflow.css`, and `settings.css`.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm check` | working tree | passed | Biome format/lint, TypeScript, module boundaries, Python syntax |
| `pnpm --filter @zjunlp/orbit-web test` | working tree | passed | 55 test files, 402 tests passed |
| `pnpm build` | working tree | passed | Web Vite build + Orbit tsdown build + asset copy |
| `pnpm --filter @zjunlp/orbit-web test:browser:page-loading` | working tree | passed | Real Chromium (`ORBIT_CHROMIUM_PATH`), 22 routes/subviews, mobile 320px, reload recovery |
| Playwright interactive UI verification (`dist/` against local daemon) | working tree | passed | Verified Overview priority, unclipped rail status, Benchmarks SubTabs & cards above fold, Runs Folders toggle, Resources 2×3 KPI & 3-col capacity grid, Configurations uniform TopBar, Dark/Light toggle, 390px mobile zero-overflow across all 9 pages |
| `pnpm verify` (full workspace) | working tree | failed (unrelated env) | `packages/orbit/test/example-adapters.test.ts` failed due to missing host Python `websockets` package; all other 132 orbit test files (1,655 tests) and all web checks passed |
| `test:browser:agents` (Vite dev watcher tests) | working tree | not_run (blocked) | Host Linux `fs.inotify.max_user_watches` limit hit by Vite dev server watcher (`ENOSPC`) |

## Next / open issues

- Optional follow-up: split remaining per-page CSS files onto shared utility tokens where useful and review secondary modals/subpages (`Compare`, `NewJob` steps 2–3, `Trial` replays) if further visual refinement is desired.
