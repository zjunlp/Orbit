# Local branch integration
branch: fix/integrate-local-20261202 · status: completed · updated: 2026-12-02

## Goal
Combine all local branch and worktree commits not yet contained in the remote default branch, preserving their histories and verifying the resulting product.

## Changes
- Integrate 43 commits from `feat/rsi-workflows` (`76b570f`) and two from `feat/harnessgrad-infra` (`b474509`), based on `origin/main` at `3f9db42`. All other local branch and detached worktree tips were already contained in that base.
- Preserve RSI environment reuse, scenario creation, benchmark-order evidence workflows, resource scheduling and Web improvements alongside native HarnessGrad execution and result retrieval.
- Resolve overlapping documentation and client changes. Keep versioned log reads, cancellable metrics, scoped artifact listings and authenticated binary downloads together; preserve both branches' task records and guides.
- Check that every file changed by only one source branch retains that branch's exact contents. No product redesign is introduced by integration.
- Give the two reviewed-registration daemon integration tests a 30-second outer deadline, consistent with neighboring lifecycle tests and longer than their existing 10-second poll. Assertions and production timeouts are unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Merge preservation and diff checks | integrated tree | passed | No unresolved conflicts or whitespace errors; unilateral changes retained; source histories preserved |
| `pnpm verify` | integrated tree | passed | Format/lint, types, boundaries, Python syntax, build; 49 script + 1527 Orbit + 396 Web tests passed; 54 opt-in tests skipped |
| Initial pull-request CI | `8749c57` | failed | Reviewed-environment test hit the default 5-second outer timeout before its 10-second poll could finish; corrected the two matching integration deadlines |
| Installed package smoke | integrated tree | passed | Offline disposable install; CLI/npx, exports/types, HTTP/Web, packaged HarnessGrad entrypoints/assets and 20 real doctor checks |
| Python SDK suite | integrated tree | passed | 211 tests, one conditional skip; initial invocations failed due to missing local dependencies, then passed using isolated declared CI dependencies |
| Native process Docker lifecycle | integrated tree | passed | Offline Orbit fixture with real labelled container/network/volume/committed-image cleanup before lease release; resource environment, nested listing, binary download and logs checked |
| Warm environment Docker lifecycle | integrated tree | passed | Real container reuse, workspace reset and daemon restart recovery; one selected test passed |
| Shared GPU memory lifecycle | integrated tree | passed | Two real CUDA contexts share an occupied card with small allocations; reservations survive daemon restart and release only after confirmed cleanup |
| Full upstream model/benchmark studies | integrated tree | not_run | This integration uses bounded development checks; source task records retain their original validation scopes |

## Next / open issues
Publish through the normal pull-request CI and merge flow. Existing product limitations remain documented in the source task records and status; this merge does not claim new benchmark validity.
