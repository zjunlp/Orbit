# Keep benchmark resource evidence scoped and repeatable
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Prevent same-named tasks from unrelated benchmark setups from contaminating resource advice,
and make the request baseline independent of Job and Trial input order.

## Changes
- Compare frozen execution settings, registration, source and conditions before combining Jobs; allow resource-file/budget changes and Agent comparisons. Legacy-only reads explain missing snapshots; mixed snapshot coverage is rejected.
- Use the newest finished solve Run by creation time and stable ID, report its provenance, and deduplicate per-task Runs with maps before aggregation.
- Explain the rules in CLI help, Web, architecture, adapter guidance and the bundled benchmark skill. No resource files are written and no allocation rule changes.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial regressions | `c168f1a` + tests | failed (expected) | 13 failures and three controls reproduce mixed setups, order-dependent advice and legacy gaps with explicit Job/Run fixtures |
| Intermediate harness checks | working tree | failed, corrected | Added required fixture method metadata and typed HTTP response parsing; no production integration failure hidden by a fake |
| Focused regression checks | working tree | passed | 72 RAM/GPU/scope/benchmark cases, followed by the actual HTTP handler test with an explicit store fixture |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,007 tests passed (49 scripts + 1,562 Orbit + 396 Web), 54 conditional skips and production builds |
| First real Docker check | working tree | failed | The four-second solve completed/cleaned but did not span a valid sampling interval; lengthened the bounded fixture before retry |
| Real daemon/Docker/CLI | final working tree | passed | Disposable adapter, three Jobs and six CPU Docker Runs; sampled solves, independent verification, latest-request agreement through API/packaged CLI, incompatible setup rejection with empty suggestion stdout, confirmed cleanup/release and empty ledger |
| Browser | final working tree | passed | Real Chromium with explicit API/Run fixtures and production usage advice; seven workflow checks including mobile provenance, recovery and existing sizing feedback; screenshots reviewed |

## Next / open issues
Matching frozen metadata cannot establish identical uncommitted source or dataset contents.
The real check is a development fixture, not benchmark/model evidence; no GPU was used.
Continue the product review with Agent discovery, mobile presentation and read-failure recovery.
