# Preserve scenario identity and taxonomy through the adapter protocol
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Carry immutable scenario identity, version and classification into catalog review, frozen task splits and evolution gates, so authored benchmarks can participate in RSI workflows with real provenance.

## Changes
- Move identity and taxonomy into the existing capabilities contract; top-level fields were silently discarded by adapter parsing.
- Derive the scenario ID from the immutable scenario digest, independent of registration spelling or path. Identical content aliases group together; changed definitions get different identities and full digest versions.
- Keep the registered setup name visible beside identity version/variant on catalog cards, including aliases.
- Keep historical jobs and split manifests unchanged. Earlier splits without this metadata must be regenerated for new evaluations; gate provenance still rejects evidence missing an immutable version or clean Git source.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Protocol / downstream reproduction | 5857267 + tests | failed (expected) | Four targeted checks showed dropped identity/classification, missing version evidence and no distinction from legacy split metadata. Image pinning is an explicit fixture; files, protocol parsing, catalog, split and gate code are real. |
| Targeted regressions | working tree | passed | 66 scenario and curriculum tests; protocol, catalog taxonomy, alias grouping, gate provenance and immutable old/new split checks. |
| Initial type check | working tree | failed | Test assertions needed optional taxonomy access and the contract permits undefined capabilities, not null. Corrected the fixtures. |
| Initial real workflow checks | working tree | failed | The disposable checker read the asynchronously refreshed catalog too early, then treated completed scoring as confirmed cleanup. Corrected both waits to follow the existing API lifecycle; both attempts cleaned their own resources. No production fallback or fake replacement was used. |
| Real daemon / Docker workflow | working tree | passed | Actual generated packages, adapter subprocesses and HTTP retain identity, version and taxonomy. Two distinct definitions plus an alias group into two identities. A frozen evolve split and independent empty/oracle controls retain the full version without a Git source; expected scores, cleanup, released leases and container absence were checked. Cached CPU image, no network or model calls; isolated temporary home removed. |
| Real Web catalog | working tree | passed | Chromium against the actual daemon: taxonomy filters retain all three registrations, setup names and full versions remain visible, aliases group correctly, no overflow at 320/390/1100px in both themes and no job is created by browsing. Reviewed mobile/dark and desktop/light card screenshots; follow-up visual capture only registered disposable scenarios and started no evaluation. |
| Full pnpm verify | working tree | passed | Format, lint, types, boundaries, Python syntax, 1866 tests passed / 53 opt-in skipped, build. Final production and Web code included. |
| Formal RSI / order-effect experiment | working tree | not_run | Development control checks establish protocol and workflow behavior; model-driven improvement, order effects and multi-machine performance are outside this check. |

## Next / open issues
Completed. Older splits missing scenario metadata require fresh splits and matching baseline/gate evidence; historical artifacts remain unchanged. Continue reviewing the benchmark-order workflow and resource scheduling. No benchmark-order effect is claimed from development fixtures.
