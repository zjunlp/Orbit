# Keep private file updates in the original directory
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Preserve existing records and unrelated files when a configuration update fails, another writer
publishes first, or the selected directory changes during preparation.

## Changes

- Pin the parent directory and exclusively create a unique sibling. Write and set mode 0600
  through its descriptor. Keep the original atomic rename and final symlink replacement behavior.
- Verify the selected directory, candidate and destination before and after the preparation
  callback. Remove only the original candidate on failure. Use the open directory through
  procfs when available so rollback can still reach a renamed directory.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Directory replacement during preparation | before fix | failed | A removal probe recorded attempts to delete a different directory's PID-named file on failure and retry. The original candidate remained. |
| Private JSON and callers | working tree | passed | 165 tests covering configuration, locks, private registries, Agent setup, phase receipts and dataset fixtures. Executor and installation tests use explicit doubles. FIFO and local Hub tests passed outside the restricted sandbox after permission errors. |
| Isolated write limits and endpoint files | working tree | passed | Eight 4 KiB file-limit failures and 64 descriptor-exhaustion failures preserved the original. After 64 successful retries, descriptor counts stayed stable. Three endpoint updates left one private file. |
| Static checks | working tree | passed | Orbit TypeScript and Biome on the edited code. |
| Daemon dataset pulls, real Docker and full verification | working tree | not_run | Reserved for the integration pass. |

## Next / open issues

Without procfs, rollback leaves a detached candidate in place. An abrupt exit can also leave a
private temporary file. Orbit does not sweep unknown files. Identity checks do not provide a
filesystem-wide lock against concurrent external edits.
