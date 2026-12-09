# RSI training scheduling and efficiency design
branch: docs/rsi-scheduling-design · status: completed · updated: 2026-12-09

## Goal
Record the target design for resource scheduling, efficiency and evaluation-budget primitives in large RSI (harness improvement) training, so it applies across RSI frameworks, benchmarks, inference sources and node layouts without adding a second state machine or scheduler.

## Changes
- design §1: note the 2026-12-09 focus on RSI training scheduling and efficiency.
- design §12 (new, target design, not implemented): measured motivation stated qualitatively; five scenario dimensions; invariants (do not change trial conditions, reuse templates not instances, opt-in for decision-changing optimizations, conservative fallback); workload DAG with sibling/parent dependencies and automatic objective switching; resource profiles, phase-aware reservations and PSI start control; inference endpoints; a new environment layer (not the retired Warm workflow); memory-constraint techniques; multi-node placement; switchable modules M0–M8; scenario matrix and trace replay validation; implementation order.
- design §10: add roadmap row 6 pointing to §12.
- status: replace the Next list with the §12 order.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Docs-only diff review | working tree on 3c1f8ea | passed | No code, contracts or tests changed; personal experiment scores, job IDs and machine names kept out of the records |
| pnpm verify | working tree on 3c1f8ea | passed | 1,439 + 283 + 7 tests passed, 46 conditional skips; example-adapter checks used an isolated venv with websockets, msgpack, msgpack-numpy and numpy (first run failed only on those missing modules) |

## Next / open issues
- M0 first: per-stage start timing, improver as a Run, trace export for replay.
- Confirm first validation scenarios (S1 single method, S3 multiple methods) and whether strict early termination may default on for frameworks that only need the best candidate.
