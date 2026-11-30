# RSI environments, generated scenarios and benchmark order
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Make repeated RSI work practical through Docker environment reuse, calibrated generated practice
scenarios, and benchmark-order comparisons, with usable Web and CLI workflows.

## Changes
- Add bounded warm development commands to the existing local Docker Run and lease lifecycle;
  retain idempotent receipts, restart recovery, workspace-only reset, logs and confirmed cleanup.
- Add declarative scenario generation/import, immutable image/runtime/content identity, independent
  grading and empty/wrong/reference controls with repeats and rescore. Reopen registered scenarios.
- Freeze benchmark orders, initial bundles, stage/admission/final conditions and budgets. Validate
  continuing editor/gate evidence, retain corrections and queued/cancelled auxiliary-job costs,
  and compare final scores without claiming a causal order effect.
- Add the Evolution Web workspace, responsive forms, draft/late-response recovery and CLI/API
  integration. Update architecture, usage guides and Agent skills.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | final feature tree | passed | 1,361 tests passed; 38 opt-in tests skipped. CI-listed Python dependencies supplied from a temporary directory. Initial suite failure from missing dependencies was resolved. |
| Warm Docker integration | feature tree | passed | Four real checks cover same-container commands, workspace reset, timeout/cancel, process cleanup, restart/idempotency, lost receipts, idle closure and released leases. |
| Native Codex CLI injection | feature tree | passed | Real installed binary invoked twice in one warm container; isolated fixture auth, no model inference. Host-only wrapper paths require the existing binary override. |
| Scenario Docker integration | final runtime | passed | Preview/create/register, all six control trials, independent grading, repeat/rescore and cleanup. Reference replay is not a solvability claim. |
| Benchmark-order evidence | final feature tree | passed | Nine core tests use explicit synthetic model results with real Store, reports, gate computation, local bundle artifacts and HTTP/CLI. Web tests cover incomplete evidence and correction with registration aliases. |
| Real browser workflows | feature tree | passed | Eight checks against a private daemon and real Docker, including late creation response after navigation, registered-scenario recovery and all three views at 390px. |
| Bounded model solve | feature tree | failed | Native CLI started, but external authentication/workspace routing was unreachable; classified invalid and cleanup confirmed. Not replaced by control results. |
| Formal RSI order-effect study | feature tree | not_run | Implementation provides evidence tooling; no scientific order-effect conclusion is claimed. |
| Cross-review and `git diff --check` | final feature tree | passed | Reviewed lifecycle, contracts, costs, provenance, restoration and final comparison status. |

## Next / open issues
Warm reuse is local development reuse, not a cross-Run benchmark pool or full container reset.
Generated scenarios currently use declarative file-processing tasks. Restore external model access
before a bounded Agent solve; formal order studies need a separately controlled design. No push,
publication or merge was requested.
