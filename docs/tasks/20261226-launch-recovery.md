# Recover Docker launches interrupted by shutdown or state write failures
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep a previous daemon from creating resources after the next daemon releases a lease.
Keep a running container cancellable when its startup record could not be saved.

## Changes

- Start local and remote Runs and send stop requests only after the outer transaction commits.
  Check for cancellation before image preparation, pull, build, service creation and remote
  submission. Once submission may have reached a worker, retain the existing reconciliation path.
- Check for shutdown when startup and after-phase preparation resume. Shutdown waits for
  outstanding volume, network and container creation requests. Image preparation and running
  workloads can finish independently.
- Reuse the recovery timer to reattach affected Runs by persisted container ID or Run name.
  Repeated failures retry together. Reapply cancellation and the original Docker start time
  without submitting the command again.
- A service whose identity could not be saved can be stopped by its returned ID before the main
  command launches. For the main container, record failure before removal. If the database
  still rejects writes, retain the lease and retry recovery. Only confirmed cleanup releases it.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Scheduling and cancellation | before fix | failed | Rolling back a lease could still start a command. An observer exception could strand a committed lease or suppress a stop. Cancellation during image and bundle lookups still triggered work. |
| Transaction and dispatch regressions | working tree | passed | 347 checks across 15 suites with real SQLite, delayed image and worker fixtures, including rejected and uncertain submissions. |
| Local containers and worker transfer | working tree | passed | Five CPU Docker submission and restart checks plus three local two-daemon checks for records, recovery and evaluation. |
| Delayed image inspection and after preflight | before fix | failed | The old daemon requested a new network and service after recovery had released the lease. A delayed after check dispatched a detached command after shutdown. |
| SQLite page limit | before fix | failed | Failed startup and terminal writes left a container without a watcher. Cancellation and reconciliation did not stop it after the database recovered. |
| Lifecycle and recovery | working tree | passed | 155 tests across 17 suites. Twelve new cases cover shutdown, SQLite page limits, label cleanup, cancellation, original deadlines and unconfirmed removal. Docker calls were explicit doubles. |
| Static checks | working tree | passed | Orbit TypeScript, focused Biome and workspace boundaries. |
| Local Docker and HTTP | working tree | passed | A temporary SQLite trigger rejected startup and failure writes. The same CPU container was reattached automatically, ran its command once and was removed on cancellation. Four more checks covered restart, placement, redaction and upgrade. |

## Next / open issues

With a persistently unwritable database, enforcement of a new cancellation or timeout can
be delayed until state writes resume. The trigger did not fill the host filesystem.
