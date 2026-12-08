# Live Docker concurrency and phase observations
branch: feat/rsi-execution-monitoring · status: completed · updated: 2026-12-09

## Goal
Bound concurrent Docker execution independently from startup admission and resource requests, while preserving process controllers and confirmed cleanup.

## Changes
- Add an optional live local Docker Run limit through the existing configuration file and `orbit config max-docker-runs`.
- Count active leases through startup, execution and cleanup; lowering the limit leaves existing work running. Process controllers remain subject to CPU/RAM admission without consuming Docker slots.
- Retain changed queue reasons, image readiness and Docker start events in existing Run history for phase timing.
- Show the current limit and holders through the resource contract, CLI and Web. Remote placement uses the destination node's own admission policy.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Config and scheduler regression | working tree | passed | Explicit launch/telemetry/cleanup doubles; 20-to-40 live limit, queued reason events, retained cleanup holders and process-controller admission |
| Full verification | working tree | passed | `VITEST_MAX_WORKERS=1 PYTHONPATH=/tmp/orbit-rsi-python-deps pnpm verify`: 1,731 tests passed, 46 conditional skips; format, types, boundaries and build passed |
| Real Docker | working tree | passed | Two task-owned Runs: cap 1 queued the second; cap 2 admitted it without restart; both succeeded, confirmed cleanup and released leases; independent process controllers remained live |

## Next / open issues
Per-node policy limits Docker Runs, not the child containers of a process Run. CPU/RAM/device admission remains independent; increasing concurrency does not promise enough resources for that many Runs. Model latency and study-specific timing summaries remain caller-owned observations outside source control.
