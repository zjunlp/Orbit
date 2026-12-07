# Execution and evaluation product scope

branch: refactor/simplify-rsi-eval-core · status: completed · updated: 2026-12-06

## Goal

Center Orbit on unified execution, resource scheduling and traceable results for agent experiments
and evaluations, with external RSI integration. Deliver a dated feature inventory, keep/remove
checklist and rewritten product READMEs.

## Changes

- Audit reachable history through `dd60477` and the existing cleanup worktree; distinguish retired
  Python v0, retained infrastructure and the built-in RSI product line.
- Record the inventory in `docs/refactor-scope.md`; update the authoritative positioning/roadmap,
  current cleanup status, documentation index and bilingual/package/plugin descriptions.
- Document configuration guards, legacy-record preservation and active-task cleanup as required
  retirement work. Existing code deletions are not claimed as completed or verified by this task.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| History and implementation audit | dd60477 + existing working changes | passed | Commit dates and representative changes checked; no private experiment results copied. |
| Documentation consistency and links | working tree | passed | 482 local links; 15 date ranges and 88 reachable revisions; bilingual agent tables; RunSpec examples; diff whitespace; status stays at 33 lines. |
| pnpm verify, initial environment | working tree | failed | Python adapter test could not import websockets; host lacked declared CI dependencies. |
| pnpm verify, temporary CI environment | working tree | passed | Pinned examples/sdk/requirements-ci.txt installed in a temporary venv; 1,690 tests passed, 45 skipped; types, boundaries and both builds passed. Existing size/build warnings remain. |
| Real Docker/GPU and package smoke | working tree | not_run | This task changes documentation; required for the wider execution cleanup before release. |

## Next / open issues

Implement the remaining removals and retirement compatibility in the inventory, including restoring
configuration submission guards. Do not treat a passing documentation check as runtime validation.
