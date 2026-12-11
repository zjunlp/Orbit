# Slim design.md to boundaries, contracts and decisions
branch: docs/slim-design · status: completed · updated: 2026-12-11

## Goal
design.md had grown to 2,242 lines (≈259 KB) of accumulated implementation detail: Web interaction
rules, edge cases, per-benchmark protocols and dated retrospectives. Reduce it to module boundaries,
public contracts, invariants and key decisions so it can be read in one sitting, without losing any
rule that is not recorded elsewhere.

## Changes
- design.md rewritten (≈600 lines). Structure: §1 positioning and invariants, §2 structure, §3 layout,
  boundaries and local state, §4 execution and resources (Run, ledger and admission, containers/services/
  phases, process backend, evidence, checkpoints), §5 API/CLI/Web, §6 Agents and auth, §7 benchmark
  evaluation (7.1 model … 7.12 trajectories), §8 multi-node, §9 non-goals and deferred work, §10 roadmap,
  §11 v0 lessons. Former §9.x material is folded into §4 and §7; §9.0/§9.13/§9.14 retrospectives,
  per-benchmark embodied protocols and Web interaction details were dropped in favor of adapter READMEs,
  guides, code and Git history. Rules without a guide (rescore, retry consolidation, usage advice,
  outcome classification) keep a compact statement.
- New docs/guides/benchmark-taxonomy.md: the six-dimension v1 vocabulary and labeling rules, moved
  verbatim from former §9.17 (only section references updated).
- Section references updated in code comments, example adapters, catalog.md, docs/README.md,
  status.md, guides/bench-adapter.md and the task index. Historical task records keep their old numbers.
- Rebased onto main after docs/prune-off-mainline-docs; design no longer links the guides that branch removed
  (workflow retirement, notifications, Run setup reuse).
- AGENTS.md §5 and docs/README.md state that design.md keeps rules short and leaves UI, edge-case and
  per-benchmark detail to code/tests, guides and adapter READMEs.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Link and anchor scan | working tree | passed | Ad-hoc script mirroring docs-links.test.ts over 269 docs after the rebase: no broken relative links; anchors into design.md and the new guide exist |
| Field names against contracts | working tree | passed | ResourceRequest, Lease, RunSpec and Run fields checked against `contracts/` |
| pnpm verify | working tree | not_run | Node 24 / pnpm are not installed in this environment; deferred by the user. Code changes are comment-only (checked line by line) |

## Next / open issues
- Run `pnpm verify` on a machine with Node 24 (changes are docs and comments only; docs-links test covers new files).
- Optional follow-ups: slim guides/bench-adapter.md (406 lines) and docs/tasks/README.md (462 lines).
