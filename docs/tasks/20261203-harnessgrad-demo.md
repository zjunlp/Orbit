# Reproducible HarnessGrad task demo
branch: feat/harnessgrad-demo · status: completed · updated: 2026-12-03

## Goal
Provide a repeatable teaching/demo case in which HarnessGrad invokes its native method and evaluator while Orbit launches individual tasks, with inspectable evidence and explicit offline scope.

## Changes
- Package a bounded offline controller and actor fixture with the existing Python task SDK.
- Use the native raise_step_cap control and native grading; retain per-round results, Run IDs, cleanup evidence and a report outside the source checkout.
- Bound native task work roots to the candidate itself. The upstream parent-of-parent default could rebind `/tmp` read-only over task scratch. Use the experiment name for an empty native run ID.
- Require successful native actor exits as well as Run/dispatch/cleanup evidence; retain upstream setup and verifiers from `load_tasks` instead of assuming the legacy scorable map selects grading.
- Document the one-command demo and its explicit scripted scope; install and rehearse a standalone local package with a pinned upstream checkout outside the development worktree.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Earlier parallel-control evidence audit | e86452d | failed | Dispatch and Run success concealed a native actor exit of 1 from read-only scratch; the earlier check did not establish actor success |
| Shallow temporary candidate and empty native run ID | working tree on bbd8b8a | passed | Real native sandbox wrote its trace and answer, original verifier passed, actor exited 0, cleanup completed |
| Native method and evaluator demo | working tree on bbd8b8a | passed | Two rounds and four distinct real Orbit task Runs; native scripted method changes the candidate, expected control grading, all actor exits 0 and leases released |
| pnpm verify | working tree on bbd8b8a | passed | Format/lint, types, boundaries, 344 Python files, 2,108 tests and build; 54 conditional tests skipped |
| Installed package smoke | working tree on bbd8b8a | passed | Packaged demo/SDK/fixtures match source; installed CLI, exports/types, HTTP/Web and 20 real doctor checks |
| Standalone installed-package rehearsal | working tree on bbd8b8a | passed | Preflight, fresh daemon and complete four-task demo from the installed package and pinned upstream, without development-worktree runtime dependencies; no active leases afterward |
| Live-model/GPU evaluation | working tree on bbd8b8a | not_run | This bounded offline control makes no model capability or GPU claim |

## Next / open issues
The pinned upstream API and local process/sandbox path are verified. Real-model runs, GPU tasks and upgrades to other upstream revisions need separate checks. No change to HarnessGrad's RSI policy or scoring is included.
