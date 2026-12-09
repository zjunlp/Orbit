# Refocus docs on two mainlines and add the scheduling plan
branch: docs/mainline-refactor (includes docs/rsi-scheduling-design) · status: completed · updated: 2026-12-09

## Goal
Refocus project documents on the two mainlines — (A) Harbor-style benchmark/agent onboarding and evaluation, (B) resource scheduling and efficiency for agent evaluation and large-scale RSI — remove off-mainline documents, and publish a standalone scheduling design and phased plan.

## Changes
- design.md: header and §1 rewritten as positioning plus mainline table, RSI boundary, core invariants, auxiliary capabilities and non-goals; §2 distribution condensed to a pointer; §6 notifications/Feishu condensed to an auxiliary paragraph; §9.13 historical roadmap replaced by a pointer; §10 rewritten as the two-mainline roadmap; the interim §12 removed in favor of scheduling.md. Section numbers §3–§9 kept stable because code comments reference them.
- New docs/scheduling.md: goals and metrics, current baseline, measured bottlenecks (qualitative, no personal scores or job IDs), invariants, scenario dimensions and matrix, workload declaration schema, scheduler core (ordering, effective reservation, start gate, objective switching), modules M0–M8, trace-replay validation, phases P0–P3 with acceptance, risks and open questions.
- Deleted: docs/research/ (upstream survey snapshots), docs/ppt/ (presentation and its licenses), docs/refactor-scope.md, redirect stubs guides/harnessgrad*.md and guides/rsi-tasks.md. Removed their references from READMEs, THIRD_PARTY_NOTICES, assets/README and packages/orbit/README (now links rsi-evaluation).
- AGENTS.md, docs/README.md and status.md rewritten around the two mainlines; AGENTS.md lists scheduling.md in the records table.
- Five historical task records linked removed files; those links became plain text marked "removed; see Git history" so the docs link test passes. Other historical references are unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Reference scan | working tree | passed | No non-historical references to removed files remain; code `design §` references still resolve (§3–§9 unchanged) |
| pnpm verify | working tree | passed | 1,439 + 283 + 7 tests, 46 conditional skips. Isolated venv supplied Python test modules (websockets, msgpack, msgpack-numpy, numpy). An earlier run failed once in the docs link test (fixed) and once with a transient `unknown option '--request-id'` while files were edited mid-run; it did not recur in two later runs |

## Next / open issues
- Scheduling P0 (scheduling.md §9).
- Decide whether strict early termination may default on for frameworks that only need the best candidate (currently opt-in).
