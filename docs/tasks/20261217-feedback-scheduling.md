# Feedback-aware local Run scheduling
branch: feat/feedback-scheduling · status: completed · updated: 2026-12-17

## Goal
Compare cross-Job Run orders under unchanged evaluation, priority, resource and cleanup rules.

## Changes
- Add optional batch hints to the SDK, framework providers, Bench and Run submissions. Estimate conditional successors from closed history.
- Project one feedback step on the current feasible queue. Record alternatives and the chosen action with the lease. Expose decisions through the timeline and CLI, and hints in Web.
- Keep normal queue order by default. See the [guide](../guides/feedback-scheduling.md) for controls and approximation limits.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| pnpm verify | 8d1d4cb6 + changes | passed | 1,903 passed, 54 skipped. Includes synthetic policy cases, SQLite queue tests with launch doubles, Python SDK and framework doubles |
| ORBIT_FEEDBACK_E2E=1 | development | passed | Five opt-in tests with real private daemons, CPU Docker and local processes. Synthetic hints. Checked priority, decisions, cleanup and release |
| Live model, GPU, multi-node and quality | same | not_run | No production workloads or external model calls |

## Next / open issues
Measure independent mixed chains with real conditional expansion and paired quality controls. The model assumes independent successors and divisible future work. Timing estimates do not establish a speedup.
