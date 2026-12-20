# RSI scheduling P0
branch: feat/rsi-scheduling-p0 · status: completed · updated: 2026-12-19

## Goal
Use declared workload and first solve leases during cold start. Test a more gradual admission controller independently of queue order.

## Changes
- Add optional single-step plans to the evaluation SDK, HarnessGrad and FlashRSI. Validate at submission and expose decision evidence via the API, CLI and Web.
- Derive coverage from committed leases and estimates from successful, released samples. Keep priority, queue aging and resource gates intact.
- Measure demand blocked by the concurrency limit. Add opt-in bounded probes, cooldown, drain protection and independent gateway signal freshness. Retain existing defaults.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Focused scheduler and provider tests | f5cc6977 + changes | passed | Local fixtures, SQLite and simulated execution |
| pnpm verify | f5cc6977 + changes | passed | CI Python 3.11, 2,060 tests passed and 59 skipped, builds completed |
| Packaged CLI offline plan | f5cc6977 + changes | passed | Python plans for DGM, RRSI, OPRO and GEPA preserve the workload and capability check with --plan |
| Real Docker, GPU and model services | f5cc6977 + changes | not_run | Offline scope to isolate shared workloads |

## Next / open issues
Validate startup, cleanup and admission under live pressure in an isolated environment before changing any default. Conditional edges do not predict which branch will execute.
