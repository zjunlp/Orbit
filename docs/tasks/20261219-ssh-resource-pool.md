# SSH resource pool and interactive placement
branch: feat/ssh-resource-pool · status: completed · updated: 2026-12-19

## Goal

Use SSH aliases to view Linux hosts, place queued Runs and return portable solve outputs for local evaluation.

## Changes

- Collect CPU, memory, disk, GPU and process reports without a remote install. Retire manual listener and token setup.
- Bootstrap the packaged worker through SSH and keep the existing scheduler, bundle cache, leases and sync loop.
- Add manual waiting, per-card previews, node and GPU targets and automatic placement in CLI and Web.
- Stage eligible read-only inputs and retain verified remote solve output before local verification and scoring.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Focused transport tests | working tree | passed | Fixed missing bundle HEAD handling and refreshed test connections after worker restart. |
| Browser interaction | working tree | passed | Chromium with synthetic reports, multi-GPU selection, drag and click, offline and observe-only states. |
| Real Docker | working tree | passed | Isolated local daemons exercised recovery and log replay. A real SSH worker ran a CPU-only manifest solve with local verification, and a browser-assigned CPU Run. |
| Initial full verification | working tree | failed | Default Python 3.10, missing Python CI dependencies and the task index pointing to an unfinished record. |
| Final `pnpm verify` | working tree | passed | Python 3.11 with CI dependencies. Checks, 2,045 tests and builds passed, 61 tests skipped. |
| Live GPU placement preview | working tree | passed | Dragging a manual Run to a busy GPU predicted a wait without taking a lease. |
| Live GPU execution | working tree | not_run | No idle GPU on an execution host during validation. |

## Next / open issues

See the [multi-node guide](../guides/multi-node.md) for placement restrictions. No live model or full-suite performance claim.
