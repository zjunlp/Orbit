# Remove the whole-experiment HarnessGrad wrapper
branch: refactor/remove-harnessgrad-wrapper · status: completed · updated: 2026-12-06

## Goal
Remove the whole-driver wrapper and result command so HarnessGrad integration focuses on independent tasks and leaves phase-aware RSI scheduling for a separate implementation.

## Changes
- Remove `orbit harnessgrad`, `harnessgrad-result`, the whole-driver Python runner and dedicated result tests.
- Keep the task executor/SDK/demo and their Python/candidate preflight; make asset lookup independent of the removed CLI and remove native driver help/config handling.
- Retain shared JSON Run submission, artifact streaming, resource variables and native Docker cleanup. Existing Run records and artifacts remain accessible.
- Move host preparation into the task guide and generic Run API documentation into the Run setup guide. Keep a short retirement notice for historical guide links.
- Check that installed packages reject removed commands, omit the old runner and retain task assets and preflight.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| pnpm verify | working tree on 5e1ecad | passed | Format/lint, types, boundaries, 343 Python files parsed, 2,100 tests passed, 54 conditional tests skipped, build |
| Installed package smoke | working tree on 5e1ecad | passed | Removed commands rejected; old runner absent; task SDK/preflight, HTTP, Web and bundled assets retained; doctor passed 20 real checks |
| Real native per-task demo | installed package from working tree on 5e1ecad | passed | Pinned HarnessGrad 4f30759; offline scripted actor and native method; two rounds, four independent Runs, successful native actor exits and grading, cleanup done and leases released |
| Live-model/GPU experiments | working tree on 5e1ecad | not_run | This removal is validated with the offline CPU integration control; no live-model/GPU claim |

## Next / open issues
Native driver backend selection and phase-aware RSI orchestration remain separate work.
