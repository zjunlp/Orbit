# Preserve configuration history and count Agent jobs correctly
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Keep retained configuration/Agent evidence visible and avoid inflating Job counts for multi-configuration evaluations.

## Changes
- Read all non-calibration jobs containing candidate methods through the existing store, filtering control-only jobs before decoding and summary work.
- Reuse current method/evidence builders; no new history store or cache.
- Count each CLI Agent and external entrypoint once per Job, retain all distinct method trials and exclude calibration usage consistently.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Reproduction | `02119d1` + regression tests | passed | 10,001 newer control Jobs hide earlier configuration evidence; multiple CLI configurations overcount one Job |
| Regression tests | working tree | passed | 81 service/hub tests; stored-job and Agent-registry fixtures are explicit fakes |
| `pnpm verify` | working tree | passed | Format, lint, types, boundaries, 2,102 tests (54 conditional skips), build |
| Real Web/API history | working tree | passed | Retained CPU tutorial: three scripted configurations across two real Jobs/six cleaned Runs, plus 10,001 metadata-only control Jobs; API keeps parent comparisons and two external Jobs; built Web restores evidence, links and mobile views; read-only, no new Runs, zero leases |
| New model/GPU execution | working tree | not_run | History/counting change; read-only check reuses real CPU fixture evidence, without model inference claims |

## Next / open issues
Authentication-test evidence retains its existing recent-Run window; this change covers benchmark Job history and counts.
