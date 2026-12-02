# RSI discovery, history and Web usability
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Remove practical blockers in repeated RSI work and improve the environment, scenario and benchmark-order Web workflows.

## Changes
- Discover native Codex behind host-only PATH wrappers without executing arbitrary scripts; retain explicit overrides and actionable diagnostics.
- Filter warm Runs before pagination through shared contracts, HTTP, CLI and Web; keep expanded environment history refreshed.
- Read and validate existing scenario definitions through authenticated, no-store API/CLI; create new-version drafts with parent provenance and fresh registration paths.
- Improve responsive Evolution navigation, environment search and command review, guided scenario creation, policy summaries, order editing and per-chain next actions.
- Guard asynchronous form completion against navigation or newer drafts; preserve explicit waiting, incomplete and unchanged result states.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | final feature tree | passed | 1,388 tests passed; 38 opt-in tests skipped. CI-listed Python dependencies supplied from a temporary directory. |
| Targeted unit, type and boundary checks | final feature tree | passed | Native discovery, filtered pagination, draft integrity and Web helpers; combined verification also passed. |
| Native Codex Docker injection | working tree | passed | Automatic discovery, no binary override; two version commands in one real warm container with isolated fixture auth. No model call. |
| Real Evolution browser workflow | working tree | passed | Nine checks against a private daemon and real Docker; selected environment survives tab changes, scenario registration/calibration and mobile layout. |
| Scenario Docker integration | final feature tree | passed | Authenticated draft read, no-store response, unauthenticated denial, frozen identity, six independent control trials, rescore and cleanup. |
| Real scenario version browser workflow | working tree | passed | Nine checks cover draft retrieval, refresh, new-version creation/registration and original preservation at desktop/mobile sizes. |
| Curriculum browser workflow | working tree | passed | Eight real Chromium checks with explicitly synthetic API evidence; order editing, policy selection, delayed saves, exact commands and mobile layout. Not a real RSI experiment. |
| Bounded model solve | working tree | failed | Native CLI starts; external workspace routing remains unavailable. Evaluation is invalid and cleanup confirmed. |
| Formal order-effect study | working tree | not_run | Requires model access and a separate controlled study; no effectiveness claim. |

## Next / open issues
Continue with Web frozen task-file preparation, historical evidence lookup and reliable scenario calibration history. Warm reuse remains local development reuse; generated scenarios remain declarative file-processing tasks. No push, publication or merge was requested.
