# Preserve native task configuration and reject conflicting recovery
branch: fix/rsi-config-recovery · status: completed · updated: 2026-12-07

## Goal
Fix review findings where HarnessGrad worker settings differed from the driver and SDK recovery returned an old result for a changed RunSpec. Preserve native RSI methods and ordinary Run ownership.

## Changes
- HarnessGrad exports effective task configuration after driver options are applied through a versioned JSON contract; its worker context restores native settings and clears worker defaults. Credentials remain environment-name references, with source aliases consumed before native role filtering. Conflicting executor overrides are rejected.
- CLI `submit --plan --json` reuses RunSpec normalization and the daemon's canonical full submission digest without connecting. JSON errors distinguish explicit rejection from uncertain acknowledgement.
- SDK tickets retain that digest. Submission, uncertain recovery, result collection and cleanup of unknown submissions require matching complete configuration. Legacy tickets derive it from retained RunSpec; conflicts neither recover nor cancel the original Run.
- Optional native executor cancellation runs before joining parallel workers. Add real review controls and extend native-driver parity checks to verify effective model settings and completed-round resume.
- Companion HarnessGrad patch: cf57eae on fix/orbit-runtime-config, based on the existing executor hook; original checkout left unchanged.
- Document that manual Ticket recovery is distinct from automatic interrupted-trial resume. No RSI algorithms or daemon scheduling states added.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| pnpm verify | working tree on 565bdcc | passed | Format, lint, types, boundaries, tests and production build; 1,698 tests passed, 46 conditional skips. Prepared isolated Python test dependencies |
| SDK and CLI regression | working tree | passed | 19 explicit CLI-double SDK tests; 11 focused CLI/protocol tests; actual canonical normalization checked separately from doubles |
| Installed npm package and Python SDK | packaged working tree | passed | CLI/npx, exports/types, HTTP, Web, assets/licenses and real doctor; SDK 0.1.1 installed/imported in an isolated Python environment |
| Real configuration/identity controls | packaged working tree | passed | Six real Runs: 12 changed-configuration variants rejected, legacy replay, fresh configuration, injected lost response after real submission, original Run ownership and native parallel cancellation; all confirmed cleanup |
| Native framework parity and runtime propagation | packaged working tree | passed | Six HarnessGrad trials plus five FlashRSI question tasks; native methods/entrypoints and scoring retained. Driver model/backend overrides, endpoint and token/thinking settings reach native actors. Completed-round resume preserves earlier records and matches native results. Offline scripted actors; no model calls |
| HarnessGrad runtime/cancellation tests | working tree on 256f94e | passed | Six focused tests, including token-name credential references (distinct from token budgets), alias consumption before role filtering, missing credential failure and parallel cancel-before-join |
| HarnessGrad expanded regressions | working tree and untouched 256f94e | failed | 65 passed, one failure and one setup error. Both reproduced on exported baseline: incomplete isolated fixture lacks base_harness.pi; offline wheel cache lacks annotated-types==0.8.0 |
| Real lifecycle suite and final audit | packaged working tree | passed | Eight real controls: replay, injected lost response, early/running/async cancellation, timeout, child failure and corrupt input. Final audit includes all 27 task-owned Runs (two from a corrected control invocation): terminal, cleanup done, leases released; no owned running/stopped containers, networks, volumes or images remain. Private daemon stopped |
| Live models / GPUs / supplied_context rerun | working tree | not_run | No model/GPU experiments; unchanged supplied_context behavior was validated in the prior integration, not rerun here |

## Next / open issues
Both fixes are committed locally for review; integration requires updating Orbit CLI/SDK and HarnessGrad together. Automatic association with interrupted trial Tickets, a stable native worker entrypoint and live budget/visual/diagnostic transfer remain open; completed-round resume does not cover them.
