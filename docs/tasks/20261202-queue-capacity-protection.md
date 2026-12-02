# Protect capacity for long-waiting experiments
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Prevent repeated smaller submissions from consuming the capacity a long-waiting eligible experiment needs, without preempting work or predicting cleanup completion times. Explain decisions in CLI/Web.

## Changes
- Retain priority/submission ordering and backfilling. After five minutes (daemon `ORBIT_QUEUE_GRACE_SEC`, zero for immediate protection), protect a blocked eligible request's allocation on one node. Reuse existing role allocation against temporary planning reservations, never persistent leases.
- Derive potential fit after Orbit leases drain using known GPU process attribution, retaining external/unknown occupancy and existing CPU/RAM estimates. Actual admission still checks current resources and leases. Keep one protected request per node and one node per request; other nodes, cards and compatible remaining capacity remain usable.
- Cancellation removes stale claims; restart reconstructs them from the retained queue. Cleanup must still finish before actual leases are released. Explicit priority remains authoritative.
- Optional `Run.queue` preserves the latest queue explanation in existing records. Resources shows the protection node and links to blocking queued Runs; its mobile queue supports keyboard scrolling. CLI uses the existing reason field. No new state machine, lease ledger or execution route.

Official sources, accessed 2026-12-02:
- [Slurm scheduling](https://slurm.schedmd.com/sched_config.html): priority protection with backfilling; time-based backfilling depends on useful duration limits.
- [Slurm bf_min_age_reserve](https://slurm.schedmd.com/slurm.conf.html): defer reservation until a pending runnable job has waited, useful when time estimates are absent or uniform.
- [Kubernetes non-preempting priority](https://kubernetes.io/docs/concepts/scheduling-eviction/pod-priority-preemption/): priority without eviction still allows later fitting workloads; queue order alone does not reserve capacity.
These informed the bounded queue policy implemented in Orbit's existing TypeScript allocator; no external scheduler/runtime or ETA model was added.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Scheduler reproduction | parent f82a82b | failed (expected) | Explicit synthetic resources/launch with real scheduler and SQLite reproduced a smaller request consuming capacity while an older large request waited. |
| Intermediate fixtures/browser assertions | working tree | failed (corrected) | Corrected external-memory fixture arithmetic, alphabetical worker ordering, the existing `/runs/` link expectation and asynchronous keyboard scrolling. |
| Scheduler regressions | working tree | passed | 11 tests in full verify: grace, repeated arrivals, cleanup, external occupancy, disjoint/multiple cards, CPU/RAM, cancellation across await, service restart, priority/eligibility and multiple worker aliases. Telemetry/launch are explicit doubles. |
| Real Docker/GPU lease check | working tree | passed | `ORBIT_GPU_QUEUE_E2E=1` opt-in test: real idle Python containers on one GPU, two holders, a larger request and later smaller request, daemon restart, large-first admission, terminal success and confirmed cleanup. No model, CUDA allocation or kernels in this queue check. |
| Browser workflow | working tree | passed | `test:browser:gpu-memory`: 4 groups in real Chromium with synthetic API/telemetry; capacity/holders, mobile light/dark, queue links/keyboard scrolling/no page overflow, shared-budget preflight. |
| Full `pnpm verify` | working tree | passed | Format, lint, types, boundaries, 1760 passed / 45 conditional skips, Web and CLI builds. |

## Next / open issues
No start-time guarantee, preemption or coordination across independent daemons. Higher-priority arrivals may still delay lower-priority work. CPU/RAM recovery uses existing lease estimates; actual admission always rechecks. Real multi-machine queue behavior and a full model workload were not run; multi-node/multi-card cases use explicit fixtures. Mobile queue details currently require horizontal scrolling.
