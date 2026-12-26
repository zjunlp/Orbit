# Keep background work and Run deadlines active
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep the daemon responsive across transient storage failures and preserve long execution budgets.

## Changes

- Schedule the initial resource check and later checks on one cancellable timer. Report a
  repeated background error once until it changes or the operation recovers. Manual checks
  still reject on failure.
- Split long deadlines into delays Node can represent. Retry failed timeout writes and save
  the stop intent with its event before signalling a process or container.
- Preserve the Agent installation timeout marker across event failures. User cancellation
  takes precedence over a pending command timeout.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Fault injection | before fix | failed | A 30-day timeout fired early. An event trigger interrupted timeout handling. An accelerated scheduler fixture produced 11 unhandled rejections and 22 duplicate diagnostics. |
| Core lifecycle | working tree | passed | 159 tests across 12 suites with temporary SQLite triggers, fake time and explicit execution doubles. The accelerated fixture then produced three diagnostics and zero unhandled rejections. |
| Local Docker | working tree | passed | Six CPU checks with a cached Python image covered restart, cancellation, Agent setup, finalizers, service ordering and volume cleanup. Agent commands and credentials were fixtures. |

## Next / open issues

Persistent storage failures can delay a stop until the intent is durable. Long deadlines
were checked using simulated time.
