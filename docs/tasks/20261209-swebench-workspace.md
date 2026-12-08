# Prepare canonical SWE-bench workspaces and collect candidate patches
branch: feat/rsi-execution-monitoring · status: completed · updated: 2026-12-09

## Goal
Let workspace candidates receive the complete public issue and repository metadata, edit the correct base revision and return a benchmark-owned patch without changing their agent or RSI method.

## Changes
- Include the original problem statement, repository location and base commit directly in candidate instructions for every supported Agent surface.
- Restore tracked sources to the declared base commit before solving. Keep prepared untracked dependencies and preserve a declared read-only certificate overlay without writing it into a patch.
- Use the existing candidate wrapper to export tracked/staged changes when no explicit `model.patch` exists. Preserve explicit submissions, agent exit status and the independent official verifier. Patch-export errors fail execution instead of manufacturing a valid empty submission.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Adapter and runtime regression | working tree | passed | 43 Python checks passed, 6 conditional native skips; new real-Git checks use explicit synthetic repositories, not benchmark scores |
| Full verification | working tree | passed | `VITEST_MAX_WORKERS=1 PYTHONPATH=/tmp/orbit-rsi-python-deps pnpm verify`: 1,736 tests passed, 46 conditional skips; format, types, boundaries and build passed |
| Real Docker patch collection | working tree | passed | Task-owned official instance container with an explicitly synthetic image HEAD and candidate edit; restored the declared base, exported the missing patch, succeeded, confirmed cleanup and released the lease. This is transport validation, not a model or benchmark score |

## Next / open issues
Official dataset defects require separate version decisions and must not be disguised as scorer repairs. Sampled transport validation does not establish full-suite parity or method efficacy.
