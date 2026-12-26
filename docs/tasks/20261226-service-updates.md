# Preserve concurrent Run updates while stopping services
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep user edits and durable cancellation intact when service inspection or shutdown
finishes after another Run update.

## Changes

- Reload the current Run before recording each stop transition. Match the service
  name and original container ID. A stopped daemon, terminal Run or replaced service
  ends the old watcher without confirming cleanup.
- Keep a confirmed stop and collect its evidence if a listener fails after commit.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Delayed service inspection | before fix | failed | The original Run overwrote a newer note, folder and cancellation in SQLite despite all three events being present. A late response after shutdown could still write and call stop. |
| Isolated Run service and SQLite | working tree | passed | Replaying both cases preserved all three updates and no longer stopped the service or added events after shutdown. Docker calls were explicit doubles. |
| Launch recovery, phases and timeout recovery | working tree | passed | 63 tests, including six new regressions for edits, shutdown, late replies for replaced services and a failing post-commit listener. |
| Static checks | working tree | passed | Orbit TypeScript, focused Biome, dependency boundaries and diff checks. |
| Live Docker | working tree | passed | Six CPU scenarios covered service phases, restart, timeout and cleanup with the cached Python image. |

## Next / open issues

The precise delay and replacement cases use controlled executor doubles.
