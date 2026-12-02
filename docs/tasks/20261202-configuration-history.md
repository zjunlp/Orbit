# Recover configuration history without changing selections
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Review the intended configuration, conditions and metric without silent fallback after a failed read or unavailable saved selection.

## Changes
- Add dated read recovery, abort signals and metric-keyed result clearing while retaining same-metric refresh results.
- Keep explicit configuration selections across search and refresh; unavailable configurations, benchmarks, conditions, task sets and metrics require explicit recovery.
- Improve narrow-screen names, filters and keyboard-scrollable version tables; document the history workflow.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Browser reproduction | `5e91069` | passed | First configuration read failure has no retry control |
| Web unit tests | working tree | passed | 400 tests including condition/task-set separation and report links |
| Chromium | final working tree | passed | Five explicit fixture flows cover dated failure recovery, hidden selections, metric switch/late replies, all five missing selections, refresh disappearance, empty history and 320px light/dark keyboard use; screenshots reviewed |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,070 tests (49 scripts + 1,621 Orbit + 400 Web), 54 conditional skips and production builds |
| Initial tutorial check | working tree | failed, corrected | The test incorrectly expected an empty control in configuration history; controls intentionally have no configuration revision. Its two Docker Runs completed and released their leases |
| Actual daemon / Docker / built Web | final working tree | passed | Retained the empty-control exclusion check, then ran an explicit scripted tutorial baseline through two additional real solve/verify Runs; saved history, search, missing task-set recovery and mobile view work; all four Runs cleaned up and zero active leases |
| Native benchmark / model / GPU validation | working tree | not_run | This round validates synthetic tutorial execution and history review only |

## Next / open issues
Implicit defaults still choose available data when the URL has no explicit selection. Statistical calculations and revision identities are unchanged; synthetic tutorial checks do not validate native benchmark scores or model behavior.
