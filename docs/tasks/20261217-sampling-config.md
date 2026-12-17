# Configurable resource sampling
branch: feat/sampling-config · status: completed · updated: 2026-12-17

## Goal
Make Run, host and GPU measurements configurable independently of scheduling and stage timing.

## Changes
- Load [sampling.json](../guides/sampling.md) on startup and validate the same file with `orbit config sampling`.
- Share node polls across active Runs. Store window summaries in existing Run events and read them with `orbit samples`.
- Preserve the CPU freshness check, distinguish missing counters from zeros and stop polls on watcher errors.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | branch | passed | 2,016 tests passed and 59 skipped. Reran after adding the missing task record linked by the index. |
| Focused tests | branch | passed | 41 tests including synthetic clocks, counters, gateway data and recovery failures. |
| Isolated daemon | branch | passed | Real process and Docker Runs, CLI reads, CPU admission, partial windows, cleanup and lease release. Verified custom periods across a daemon restart with a synthetic gateway. |
| Local host and GPU | branch | passed | Read Linux counters and local device utilization and memory with nvidia-smi. |
| Live inference | branch | not_run | No remote gateway connected. |

## Next / open issues
Check sampling overhead at high concurrency and the freshness of the deployment's gateway file.
