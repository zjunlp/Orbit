# Align preflight and worker placement with startup protection
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Explain temporary startup limits before submission and avoid dispatching work to a worker that reports no startup capacity when another node can accept it.

## Changes
- Reuse existing disk and concurrent-start protection in preflight and remote scheduling.
- Project current local startup counts and limits through the existing resource report; account for unreported dispatches conservatively without another persisted ledger.
- Explain startup waiting and missing older-worker reports in CLI/Web; do not promise immediate execution from a snapshot.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression reproductions | 06d345c + tests | failed (expected) | Four failures: local startup limit, local low disk, remote low disk and delayed startup reports. Explicit telemetry and launch doubles. |
| Targeted scheduler/cluster suite | working tree | passed | 51 tests; includes live projections over cached telemetry, reported-lease deduplication, worker fallback and legacy behavior. Explicit telemetry and launch doubles. |
| Real Docker startup workflow | working tree | passed | Task-owned service health check holds preparation; preflight and the next Run wait at a limit of one, then both Runs succeed after readiness and all containers/leases are cleaned. Cached image, CPU only, no external network/model. |
| Initial Chromium attempt | working tree | failed | Resource and responsive checks passed, then navigation to Evolution produced a blank page and timed out. Cause not established; retained failure screenshot and added diagnostic capture for future failures. |
| Standalone Chromium recheck | working tree | passed | All 12 browser groups, including Evolution form/preflight, with explicit API/hardware fixtures; 320/390/900 px light/dark layouts, startup waiting and legacy reports. Startup panels visually reviewed. |
| Full pnpm verify | working tree | passed | Final run exited 0: format, lint, type checks, module boundaries, 1782 tests and production builds; 47 opt-in checks skipped. |

## Next / open issues
Two-machine behavior and actual disk exhaustion were not run. Resource reports remain snapshots and worker-local admission is authoritative; the one navigation timeout did not recur in the standalone browser check.
