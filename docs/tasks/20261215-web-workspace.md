# Evaluation workspace and report review
branch: feat/web-workspace · status: completed · updated: 2026-12-15

## Goal

Make launching, inspecting and exporting an evaluation straightforward, and show why local Runs are waiting.

## Changes

- Use Evaluations as home with a first-use action, queue and validity links, selectable comparisons and setup history. Keep previous links and shortcuts.
- Apply the leaf green palette to navigation, progress and charts. Support light and dark modes, keyboard review and narrow layouts.
- Separate benchmark registration, agent evidence and compatibility checks. Carry setups into a three-step evaluation form.
- Pin results, sample navigation and adopted execution evidence to the requested report. Mark missing evidence and distinguish whole-job timing.
- Download saved JSON in the browser. Use daemon exports for trajectories, with explicit scope, output location, receipt and recovery guidance. Support selected Runs, preflight and trajectory rebuilds.
- Show queue reasons and related leases before capacity details when Runs are waiting.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | 6792101f + working tree | passed | Used a command-scoped Python path for the embodied adapter test dependencies. 8 script, 1,467 core and 298 Web tests passed. 48 core tests skipped. |
| Built Web in Chromium | 6792101f + working tree | passed | Isolated daemons for 17 routes and subviews, asset recovery and catalog checks with a local development adapter. |
| Chromium with synthetic API responses | 6792101f + working tree | passed | Review across revisions, precise Run links, export receipts and interruption, queue blockers, onboarding, comparison, long logs, responsive layouts and both themes. |
| Real workload | 6792101f + working tree | not_run | Web change only. No user experiments, real Agent invocation or GPU work. |

## Next / open issues

Validate discoverability of pinned exports and queue blockers with first-time users.
