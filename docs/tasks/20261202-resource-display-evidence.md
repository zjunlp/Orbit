# Keep resource displays faithful to measurement evidence
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Distinguish unobserved readings from measured zero wherever individual Run usage is reviewed.

## Changes
- Share the independent RAM/CPU/GPU evidence rule through the existing pure metrics module, including legacy records.
- Apply it to Run/Trial summaries, CLI, new usage events, OOM diagnostic text and notification-card rendering; preserve independent failure evidence.
- Label main-container requests separately from whole-Run measurements, which include services.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression reproduction | `ceead38` | passed | Initialized usage displayed as measured zero; no shared evidence helper |
| Related unit tests | working tree | passed | 80 Orbit tests and three Web rendering tests; first readings, genuine zero, legacy evidence and OOM; notification rendering only, no messages sent |
| Chromium | final working tree | passed | Eleven explicit-fixture flows, including Run/Trial first readings, unknown values, measured zero and OOM at 320px in both themes; screenshots reviewed. Initial exact-text locator also included explanatory children; corrected the test locator |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,084 tests (49 scripts + 1,634 Orbit + 401 Web), 54 conditional skips and production builds |
| Actual daemon / Docker / built Web | final working tree | passed | Retained actual GPU solve and unsampled CPU verifier display correctly in CLI and built Run/Trial pages; two new bounded CPU Docker controls produce matching usage events, confirmed container cleanup and zero active leases |
| Native benchmark / model / notifications | working tree | not_run | Development controls and saved records only; notification card rendering tested without sending |

## Next / open issues
Historical event text is not rewritten. A usable reading does not guarantee continuous observation or per-role peaks.
