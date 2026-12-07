# Web UI visual overhaul and workflow clarity
branch: feat/web-ui-visual-overhaul · status: completed · updated: 2026-12-03

## Goal

Substantially improve visual depth, typography legibility, card craft, and at-a-glance workflow clarity across all Orbit Web UI views in both Dark and Light themes without changing daemon APIs or contracts.

## Changes

- **Design tokens & shell (`packages/web/src/styles/tokens.css`, `styles.css`, `App.tsx`)**:
  - Upgraded Dark obsidian palette with ambient top workspace radial glow (`--bg-glow`) and cool-slate Light canvas (`#eef1f7`) so pure-white elevated cards separate cleanly from the canvas.
  - Added architectural card surfaces (`--card-bg`, `--card-highlight`, `--shadow-card`, `--shadow-card-hover`), tinted `.card-h` headers (`--surface-header`), and multi-hue accent tokens (`--hue-indigo/violet/cyan/emerald/amber/rose`).
  - Raised typography scale globally (body `14px`, page H1 `26px` / hero H1 `30px`, card headers `14px`, table cells `13.5px`, row height `42px`, minimum metadata `12px`, taller inputs/buttons).
  - Added a persistent `Quick jump… ⌘K` search button and live active-run count badge (`.rail-badge`) in the navigation rail, plus frosted-glass `.topbar`.
- **Overview (`packages/web/src/pages/Overview.tsx`, `overview.css`)**:
  - Replaced the flat header with an atmospheric `.overview-hero` banner containing an interactive 4-step workflow strip (`01 Pick a benchmark` → `02 Connect an Agent` → `03 Run evaluation` → `04 Compare & evolve`) with live counts and direct navigation links.
  - Upgraded the 3 KPI summary cards with colored top accents and icon medallions; filled the left Activity column with quick actions and a `RunHealthSummary` stacked status bar + pass-rate pill; added semantic color tones (`score-hi`, `score-mid`, `score-lo`, `bad`) to review chips; colored all 6 taxonomy discovery cards individually.
- **Benchmarks (`packages/web/src/pages/bench/BenchmarkLibrary.tsx`, `taxonomy.css`)**:
  - Assigned 6 distinct hues to the taxonomy dimension bar, upgraded benchmark cards with architectural elevation and full domain emblem color coverage, moved local setup readiness into a header status pill (`is-ready` emerald accent + primary `Evaluate` CTA), and eliminated `10px`–`11px` micro-text.
- **Evaluations (`packages/web/src/pages/bench/Jobs.tsx`, `launch.css`)**:
  - Added a 4-card live evaluation summary ribbon (`Shown evaluations`, `Active / verifying`, `Completed`, `Benchmarks covered`), recessed status bar, and semantic color-coded result chips.
- **Resources (`packages/web/src/pages/Resources.tsx`, `styles.css`)**:
  - Added hardware subsystem eyebrows and tone accents to the 6 top telemetry cards, recessed metric cells inside `CPU capacity` / `Memory capacity` / GPU capacity breakdowns, and hardware slot badges (`.gpu .idx`) on GPU tiles.
- **Agents, Configurations, Evolution & Runs (`Agents.tsx`, `agents.css`, `Configurations.tsx`, `hub.css`, `evolution/Environments.tsx`, `environments.css`, `evolution.css`)**:
  - Added `Ready` / `Needs setup` readiness pills and emerald ready accents on Agent cards; enhanced Configuration trend SVG charts with subtle gradient area fill, dashed gridlines, and larger axis text; transformed the Evolution empty state into a visual 3-step onboarding showcase; tuned Runs table column widths so `Compare` and duration never truncate.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm check` | `feat/web-ui-visual-overhaul` | passed | Biome, TypeScript (`tsc` + workspace typecheck), boundaries, python syntax |
| `pnpm --filter @zjunlp/orbit-web test` | `feat/web-ui-visual-overhaul` | passed | All Web unit and CSS contract tests |
| `pnpm build` | `feat/web-ui-visual-overhaul` | passed | Built `@zjunlp/orbit-web` and `@zjunlp/orbit` (`dist/web` updated) |
| `pnpm --filter @zjunlp/orbit-web test:browser:page-loading` | `feat/web-ui-visual-overhaul` | passed | Real headless Chromium across 22 routes/subviews, desktop & 320px |
| Interactive Playwright verification & Dark/Light visual audit | `feat/web-ui-visual-overhaul` | passed | 9 desktop routes (Dark & Light) + 390px mobile zero overflow, unclipped rail status |
| Vite dev-server browser tests (`test:browser:agents`, etc.) | `feat/web-ui-visual-overhaul` | not_run | Blocked on host by `ENOSPC: System limit for number of file watchers reached` |
| `packages/orbit/test/example-adapters.test.ts` (full `pnpm test`) | `feat/web-ui-visual-overhaul` | not_run | Unrelated to Web UI; host Python lacks `websockets` |

## Next / open issues

- Awaiting user review on the live daemon (`http://127.0.0.1:7717/`) and authorization before merging `feat/web-ui-visual-overhaul` into `main` or pushing.
