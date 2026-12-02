# Recover evaluation list reads
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Make evaluation-list and registration reads independently recoverable while preserving user context.

## Changes
- Reuse a shared read-status component for library, local setups and evaluations, with successful receipt time and explicit retries.
- Distinguish initial failure from loading/empty data; preserve rows, URL filters and comparison selections through failed/slow refreshes.
- Add filter reset and keyboard access to the horizontally scrolling results table; forward abort signals to both reads.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression reproduction | `bf3848e` | passed | Explicit Chromium read failures leave the list loading without the expected recovery heading |
| Chromium recovery and responsive review | final working tree | passed | Five evaluation-list flows and five catalog regressions using explicit API fixtures; reviewed 320px light/dark controls and keyboard-scrolling results |
| Intermediate checks | working tree | failed, corrected | Used a semantic named section for keyboard scrolling; corrected the temporary live-check assertion to read release time from the Run lease |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,062 tests (49 scripts + 1,613 Orbit + 400 Web), 54 conditional skips and production builds |
| Actual daemon / built Web | final working tree | passed | Retained synthetic tutorial evaluation loads and refreshes with its selection; desktop/mobile layout checked, twelve existing cleaned-up Runs unchanged and zero active leases |
| Real experiment execution | working tree | not_run | Read-only Web change; failure checks use explicit API fixtures |

## Next / open issues
The existing API still returns the latest 200 evaluations; historical pagination is separate work.
