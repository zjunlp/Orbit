# Desktop evaluation workflow polish
branch: feat/web-ui-polish · status: completed · updated: 2026-12-15

## Goal

Make benchmark actions predictable and keep context visible while choosing setups, reviewing evaluations and filtering Runs.

## Changes

- Keep the same four actions on each benchmark. Separate registration counts from selection, show scope and searchable setups in a URL-backed side panel and keep comparison controls near the viewport bottom.
- Compact the library list and filters. Add keyboard search, restore focus on closing details and show the platform shortcut in the sidebar.
- Improve Agent details, launch task selection and recovery when reusing old task lists. Keep evaluation selection visible across pages and link invalid counts to filtered trials on the selected report.
- Align Run counts with the active filters, expose partially selected groups and keep resource navigation and queue controls stable.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | 28ed82f5 + working tree | passed | Used a command-scoped Python path for test dependencies. 8 script, 1,467 core and 298 Web tests passed. 48 core tests skipped. |
| Chromium with synthetic HTTP responses | 28ed82f5 + working tree | passed | 12 browser scripts covering desktop card geometry at five widths, setup search, comparison, report review, Agent selection, trajectory exports, Runs and resource queues. Also inspected the bundled catalog with synthetic registrations in both themes. |
| Built Web in Chromium | 28ed82f5 + working tree | passed | Isolated local daemons for 17 routes and subviews, navigation, loading recovery and the catalog with a local development adapter. |
| Real workload | 28ed82f5 + working tree | not_run | UI changes only. No user experiment, Agent process or GPU job. |

## Next / open issues

Optional usability follow-up on the visibility of setup selection in a large catalog.
