# Run correctness and scheduling integration
branch: feat/integrate-local-evaluation · status: completed · updated: 2026-12-20

## Goal
Preserve cancellation, lease ownership and evaluation validity across launch, restart and remote refusal.
Combine scheduling inspection, feedback ranking and offline replay with SSH placement and sampling.

## Changes
- Persist queued cancellation before yielding. Check the current lease and stop intent before spawning.
  Restore pending stops on process recovery, including when an exit code is already available.
- Make worker refusal, sync removal and the Run event atomic. A failed write leaves the original sync available.
- Block Harbor verification when stopping the agent cannot be confirmed, including a missing launcher.
- Apply local reservation limits consistently in placement, admission and feedback. Rank manually placed
  local leases with their effective placement and exclude remote leases.
- Keep [Schedule](../guides/schedule-trace.md), [feedback policies](../guides/feedback-scheduling.md)
  and [offline replay](../guides/scheduling-measurement.md) on the same Run records.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Process and remote regressions | b7c67df9 | passed | Controlled processes and worker responses, SQLite rollback and recovery |
| Agent stop | 3ca4d373 | passed | Disposable CPU Docker container, launcher and child stopped, cleanup confirmed |
| Harbor verification | b7c67df9 | passed | Official Harbor runtime, offline environment fixtures for single and multi-step grading |
| Chromium | b7c67df9 | passed | Private daemon with synthetic traces and report fixtures, downloads and narrow screens |
| Embodied SDK | 2207d2a0 | passed | 210 passed, 1 skipped |
| `pnpm verify` | b7c67df9 | passed | Frozen offline install, checks, 2,268 tests passed and 61 skipped, Web and CLI builds |
| Placement and ranking | b7c67df9 | passed | Local and remote targets, simulated worker |
| Live SSH, GPU and model-backed Harbor trial | b7c67df9 | not_run | No external evaluations or changes to running deployments |

## Next / open issues
Check real workload estimates and throughput separately. The transaction change prevents new partial
requeues. It does not repair historical records with missing sync state.
