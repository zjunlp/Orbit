# Preserve missing resource node selection
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Prevent a missing selected worker from silently displaying local GPU, CPU and memory capacity.

## Changes
- Retain the requested node in the URL, heading and selector; explain missing reports and offer refresh or explicit local selection.
- Resume the same worker when its report returns and keep long node names usable on narrow screens.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression reproduction | `c60a7ed` | passed | Chromium fixture removes the selected worker; the expected missing-report heading never appears because local resources are shown |
| Chromium recovery and responsive review | final working tree | passed | 18 resource-page checks with explicit API fixtures; disappearing/reappearing worker, failed refresh, local selection and local-name alias. Reviewed 320px light/dark screenshots without horizontal overflow |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,062 tests (49 scripts + 1,613 Orbit + 400 Web), 54 conditional skips and production builds |
| Real GPU scheduling | working tree | not_run | Read-only Web presentation change; browser resource reports are explicit fixtures |

## Next / open issues
The absent-node message describes the loaded report; it does not infer whether a worker was removed or will reconnect.
