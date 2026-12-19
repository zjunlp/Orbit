# Model evaluation and RSI scheduling
branch: docs/scheduling-model · status: completed · updated: 2026-12-19

## Goal
Define what the scheduler can observe and control before comparing policies.

## Changes
Separate feedback groups, frozen trial positions and physical leases in the [problem model](../scheduling-model.md) and [plan](../scheduling.md). Identify the owner and earliest availability of each input. No runtime or API change.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Contract and implementation review | f5cc6977 | passed | Checked plan expansion, Run construction, admission, lease release, report delivery and SDK timing |
| Worked examples | f5cc6977 | passed | Node assertions with synthetic tasks, history and a store double. Checked resource overrides, online estimates, LPT ties, shared solve work and both one-step lookahead choices |
| Resource accounting | f5cc6977 | passed | CPU, RAM, per-card fit and startup protection with synthetic snapshots |
| Document checks | branch | passed | Checked changed links and anchors, Markdown tables, math delimiters and whitespace |
| Full CI and live evaluation | docs only | not_run | No implementation change. Synthetic examples cannot establish speedup |

## Next / open issues
Measure how often multiple actions are feasible, what the scheduler can distinguish and how much delivery time is missing from Run timelines.
