# Keep daemon auto-start in the selected home
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep an automatic start from opening a second installation if a home link changes while
the CLI waits for the startup lock or the child process loads.

## Changes
- Resolve the home for the startup lock, log and endpoint checks. Verify the selected
  directory while waiting and before returning a connected client.
- Pass the expected device and inode to the child. Clear the internal setting at entry and
  verify the home before taking the daemon lock. Keep the selected path spelling for leases
  that predate stored ownership.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Two temporary homes and a busy startup lock | Before fix | failed | Switching the link while a real CLI waited made an empty listing start the second daemon, create its database and change permissions. |
| Same CLI over loopback | Working tree | passed | Switching homes aborted without new files in either home. A link to the same directory started and stopped normally. |
| Upgrade over loopback | Working tree | passed | A flat v16 fixture with a synthetic lease produced a migration backup and kept its original owner alias. Missing data blocked startup. |
| Auto-start, storage daemon, paths and locks | Working tree | passed | 44 tests including a switch inside the spawned child, five concurrent clients and recovery after early exit. Resource probes used fixtures. |
| Orbit typecheck and focused Biome | Working tree | passed | No new packages or persistent records. |
| Docker and live workloads | Working tree | not_run | CLI checks used empty queues and isolated temporary homes with external tools disabled. |

## Next / open issues
Moving a live state directory remains unsupported. Restore the original location before retrying.
