# Orbit project homepage
branch: feat/project-homepage · status: completed · updated: 2026-12-15

## Goal

Introduce evaluation and scheduling to new users without changing the local evaluation workspace.

## Changes

- Serve `docs/index.html` and `docs/assets/home/` as static files. The page opens in Chinese and supports `?lang=en`.
- Show CLI examples, benchmark families, agent validation scope, RSI prerequisites and install commands. No daemon or external assets are needed.
- Use the shared Orbit mark, an original lunar illustration and local Inter and JetBrains Mono fonts with their licenses.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | 28ed82f5 + working tree | passed | Local HTTP at 320, 390, 768, 1024 and 1440 px. Checked both languages, navigation, example panels, copied commands, local document targets and overflow. Also checked direct file loading and manual copy fallback. |
| Catalog and commands | 28ed82f5 + working tree | passed | Compared the family and agent counts with the shipped definitions and all three installer commands with the README. |
| `pnpm verify` | 28ed82f5 + working tree | passed | 8 script, 1,467 core and 298 Web tests passed. 48 conditional core tests skipped. |
| Live evaluation | 28ed82f5 + working tree | not_run | Static documentation only. No Docker, GPU or model workload required. |

## Next / open issues

Keep the displayed counts and examples in sync with the catalog when adding integrations.
