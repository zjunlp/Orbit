# Interactive Orbit project homepage
branch: codex/feat-homepage-refresh · status: completed · updated: 2026-12-17

## Goal

Help visitors understand a score, find an integration and reproduce the CPU tutorial locally.

## Changes

- Retain the bilingual static page and add keyboard and touch controls for satellite position.
- Show the tutorial report, verification evidence and resource requests with matching CLI and SDK examples.
- Link each benchmark family to a guide. Test the public list against the built-in catalog.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | 840e84c9 + working tree | passed | Both languages at 22 widths from 320 to 1920 px. Checked orbit bounds, reduced motion, deep links, filters, keyboard, touch emulation, clipboard fallback and offline preview. |
| CPU tutorial | 840e84c9 + working tree | passed | Real Docker in an isolated home. Four control trials, cleanup and rescore passed. Compared the raw grading scale with the report, evidence query, timeline and Python SDK. |
| `pnpm verify` | 840e84c9 + working tree | passed | Build and 1,904 tests passed. 54 conditional tests skipped. |
| Physical devices | 840e84c9 + working tree | not_run | Browser emulation only. |

## Next / open issues

Keep guide links and installation examples current with the supported catalog and releases.
