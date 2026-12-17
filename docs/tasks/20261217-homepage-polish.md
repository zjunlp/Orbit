# Orbit homepage navigation and quickstart
branch: codex/homepage-polish · status: completed · updated: 2026-12-17

## Goal

Help visitors find supported integrations and reproduce the example from the homepage.

## Changes

- Put the integration directory after the overview. Add keyboard search, category icons and direct links to the relevant guide sections.
- Link report selection to the corresponding verdicts and evidence command. Use the same score scale as the CLI.
- Synchronize the installer controls and include the full registration and calibration sequence. Check homepage links, control targets and calibration commands in CI.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CPU example | a68aceb7 | passed | Real Docker in an isolated home. Four valid control trials, both evidence filters, report, timing, rescore and cleanup verified. |
| Chromium | a68aceb7 + working tree | passed | Both languages, 28 widths from 320 to 1920 px, direct links, touch emulation, keyboard, copy fallback and reduced motion. |
| Links and commands | a68aceb7 + working tree | passed | Checked local assets, anchors and repository links. Parsed shell and Python examples. |
| `pnpm verify` | a68aceb7 + working tree | passed | 1,946 tests passed and 54 conditional tests skipped. Builds passed. |
| Physical devices | a68aceb7 + working tree | not_run | Mobile checks used Chromium emulation. |

## Next / open issues

Check the public homepage after deployment.
