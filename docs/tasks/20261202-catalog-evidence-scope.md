# Scope catalog evidence to matching benchmark settings
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Keep historical calibration and Agent results from implying that a replacement benchmark configuration was checked.

## Changes
- Compare frozen registration settings before using jobs for catalog calibration, methods, capability fallback and compatibility evidence.
- Show matching, other-setup and unknown legacy job counts in Web/CLI while retaining evaluation history.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression reproduction | `5930465` | passed | Four cases fail as expected for obsolete/unknown evidence, capability fallback and compatibility; label-edit control passes |
| Intermediate fixtures | working tree | failed, corrected | Explicit fixture auth fields, ARIA semantics, duplicate-text browser selectors and expected rescore Run count corrected; both preliminary real calibrations succeeded and their twelve Runs each were confirmed cleaned up through the API |
| Focused tests | working tree | passed | 91 backend catalog/service/compatibility/CLI tests and 8 Web catalog tests; matching is applied before the five-report limit |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,062 tests (49 scripts + 1,613 Orbit + 400 Web), 54 conditional skips and production builds |
| Actual Docker/API/built Web | final working tree | passed | Tutorial empty/oracle calibration with independent verification and rescore: four valid trials, twelve successful Runs and no retained leases. Replacement settings lose the current badge, history remains accessible, returning to matching settings restores evidence without a new job |
| Chromium screenshot review | final working tree | passed | 320px light/dark history explanation and working history link; no horizontal overflow |
| Native benchmark/model/GPU validation | working tree | not_run | The real check is a synthetic development tutorial; it does not establish native benchmark or model validity |

## Next / open issues
Match recorded registration settings only; in-place checkout, resource-file or executable changes still require fresh checks.
