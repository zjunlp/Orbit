# Isolate process fixtures and verify Docker startup recovery
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Run process-only evaluation checks without a Docker service and keep a failed startup assertion from blocking the next real Docker test.

## Changes
- Use explicit empty Docker inventories for the process fixtures. ORBIT_E2E=1 still uses the real inventories.
- Wait for completion and final report publication before comparing retained lists. No production cleanup or lease behavior changes.
- Compare the container ID persisted during startup with Docker and the recovered Run. Cancel and await cleanup of the fixture's sleeper on test failure.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Process fixture without Docker | 02c80f89 | failed | Seven tests failed with unavailable Docker inventories. |
| Isolated process fixtures | working tree | passed | All 16 passed without a Docker command on PATH using explicit inventory doubles. |
| Isolated process fixtures with ORBIT_E2E=1 | working tree | passed | All 16 passed using the local Docker inventory and the same synthetic ASI runner. |
| Real Docker recovery before the test fix | pre-fix fixture | failed | The fixture expected no container ID after creation. The sleeper then blocked the next cancellation test. |
| Real CPU Docker checks | working tree | passed | All 10 checks for submission, recovery, startup capacity, CPU and memory passed. |
| Injected assertion failure in a disposable copy | working tree | passed | The cancellation test still ran successfully after the deliberate failure. No fixture container or test home remained. |

## Next / open issues
The tests run real child processes with a fixture runner. They make no model calls.
