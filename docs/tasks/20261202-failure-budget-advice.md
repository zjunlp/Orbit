# Bind resource-failure advice to each failed Run's budget
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Avoid repeatedly enlarging adequate current requests because older attempts failed at smaller limits.
Retain larger failure limits and keep usable timing evidence independent of CPU/RAM sampling.

## Changes
- Derive OOM and timeout increases from the affected Run's own limits; a larger known failed memory limit cannot be ignored.
- Explain failed limits in CLI/Web usage notes and preserve the RAM-reduction guard after memory kills.
- Keep timestamp/deadline evidence useful when resource sampling is unavailable, preserving shared-batch exclusions.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production reproduction | `e9386ce` | passed | Explicit records reproduce repeated increases from smaller historical failures, advice below a larger known OOM limit and absent unsampled timing advice |
| Initial regressions | `e9386ce` | passed | Ten of twelve new cases fail as expected; legacy timeout-reason and shared-batch controls pass |
| Focused checks | working tree | passed | 102 related sizing, scope and benchmark tests; final 12 new cases pass after service fixtures are constructed through the contract |
| Intermediate checks | working tree | failed, corrected | Service test records initially lacked defaulted fields; a browser assertion targeted an internal key instead of its visible label. Both fixtures corrected; inherited irrelevant GPU measurements removed from the CPU history fixture |
| Chromium and screenshot review | final working tree | passed | Ten explicit API/Run fixture flows, including historical failure limits, adequate current budgets and unknown sampling with independent timeout advice; narrow display checked with no unexpected requests or page errors |
| Real Docker history | final working tree | passed | Explicit bounded CPU adapter: small-memory OOM, short-deadline timeout and successful larger-budget solve with independent verifiers. API and packaged CLI agree without repeated RAM/deadline increases; all six Runs have confirmed cleanup and released leases, active ledger empty |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,036 tests (49 scripts + 1,591 Orbit + 396 Web), 54 conditional skips and production builds |
| New GPU/model/native benchmark equivalence | working tree | not_run | Resource-advice correction; the real development fixture does not establish native benchmark validity or change the allocator |

## Next / open issues
Suggestions remain evidence-based heuristics for review; no resource file is changed automatically.
Continue improving benchmark onboarding, documentation access and Web usability.
