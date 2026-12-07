# Narrow the RSI removal boundary

branch: refactor/simplify-rsi-eval-core · status: completed · updated: 2026-12-06

## Goal

Limit deletion to Warm, Scenario, Curricula, Gate, Evolver and Transfer Matrix; retain every other
existing feature. This decision supersedes the wider cleanup scope in the earlier inventory task.

## Changes

- Correct the inventory, design, status and bilingual READMEs; retain resource hardening, both
  HarnessGrad integrations, configuration history, task splitting, notifications and presentation.
- Identify collateral removals of configuration history/lineage, Configurations and expected-revision
  validation for restoration. Preserve pre-existing runtime edits and staging during this documentation change.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Scope consistency, local links and diff whitespace | working tree | passed | Six removal groups; 490 local links/anchors across 12 documents; status below 40 lines; 13 stale browser scripts classified as 12 removals and one restoration. Runtime diff and index unchanged. |
| pnpm verify | preceding documentation revision on dd60477 | passed | Earlier full run passed 1,690 tests with 45 skipped using the temporary CI Python environment; this follow-up changes only Markdown. |
| Real Docker/GPU and package smoke | working tree | not_run | Documentation-only follow-up; still required for affected retirement paths before release. |

## Next / open issues

Restore collateral removals, finish retirement compatibility, then validate the six workflow removals.
This task records the boundary; it does not claim runtime removal or restoration is complete.
