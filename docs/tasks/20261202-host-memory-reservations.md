# Retain host-memory reservations across scheduling passes
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Prevent local startup and delayed worker reports from reusing RAM already promised to active Runs, while keeping measured memory useful and explaining remaining capacity in CLI/Web.

## Changes
- Apply active lease budgets to MemAvailable on every admission: reserve the amount not yet observed in known container anonymous memory. Keep the existing total-memory ceiling and cleanup rules.
- Reuse the existing usage sampler's container identities, reading current cgroup memory for admission; never use historical peaks or count reclaimable filesystem cache as resident credit. Missing measurements keep the budget reserved.
- Optional NodeResources memory attribution and live scheduling projection use the existing API/worker reports; no new ledger or persisted state.
- Unreported remote leases cannot explain measured worker CPU load merely because their predicted timestamps have aged. Active remote reservations remain included after terminal execution while cleanup is still being synchronized.
- CLI/Web distinguish system-available RAM, remaining reservations and schedulable RAM. Worker cards retain explicit absence for old projections.

Kernel references consulted 2026-12-02: [MemAvailable](https://docs.kernel.org/filesystems/proc.html) estimates memory available without swapping and includes reclaimable cache; [cgroup memory.stat](https://docs.kernel.org/admin-guide/cgroup-v2.html) distinguishes anonymous memory from filesystem cache. Admission uses the known anonymous lower bound.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial reproductions | f717197 + tests | failed (expected) | Three regressions: local startup RAM reused on the next pass, delayed remote RAM overdispatch, and aged unreported CPU leases clearing external load. Explicit telemetry/launch doubles with real scheduler/SQLite. |
| Cleanup-window reproduction | working tree before mirror fix | failed (expected) | Terminal remote execution with failed cleanup incorrectly disappeared from predicted resource accounting; corrected by using existing open syncs and active leases. |
| Targeted suite | working tree | passed | 55 allocation, sampling, scheduler and placement checks, using explicit telemetry and launch doubles. |
| Full pnpm verify | working tree | passed | Format, lint, type checks, module boundaries, 1775 tests and production builds; 46 opt-in checks skipped. |
| Real Docker memory workflow | working tree | passed | One real CPU container holds 32 MiB: current anonymous measurement, remaining budget, daemon restart and confirmed cleanup/release. Cached image, no GPU/model/network; task-owned resources only. |
| Chromium resource workflow | working tree | passed | 11 browser groups with explicit API/hardware fixtures, including RAM capacity, legacy reports and 320/390/900 px light/dark layouts. Worker cards also reviewed visually. |

## Next / open issues
Memory reads remain snapshots; no cross-daemon admission coordination or host memory hard partition is introduced. Delayed worker and failed-cleanup scenarios use explicit test doubles; two-machine behavior and forced host-memory pressure were not run.
