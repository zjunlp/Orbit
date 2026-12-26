# Persist the Docker container ID before starting a Run
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Prevent a delayed create or restart from executing a cancelled command or treating an idle container as a success.

## Changes
Create and start separately. Require a saved main container ID before start. On restart, use the saved ID or check home, Run and attempt labels before adopting a container by name. Older records use creation time. Honor cancellation during startup and keep a lost result when prior execution is possible.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Recovery and cleanup | working tree | passed | 214 focused tests with real SQLite and explicit Docker doubles. A delayed create after daemon exit stayed idle. Failed cleanup retained the lease. |
| Real CPU Docker | working tree | passed | Two daemon starts and five seeded interruption cases covered created, cancelled, other home, prior attempt and legacy. No command ran. Only owned containers were removed. |
| CPU integration | working tree | passed | Five local scenarios and two remote record scenarios passed using cached images and loopback daemons. |

## Next / open issues
A create that finishes after recovery can leave an idle container until the next reconciliation.
