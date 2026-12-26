# Pin the state directory for a running daemon
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Prevent an existing connection from reading or modifying a different installation that
appears at the same path while the daemon is running.

## Changes

- Record the physical home directory before acquiring the lock. Check it when reading
  storage, admitting new work, publishing the endpoint and releasing the lock.
- Bind private registries to their original parent directory. Keep accepting atomic updates
  to individual files. Reuse the bound dataset registry when resolving policy weights.
- Invalidate cached and in-flight space readings on replacement. Resume normal checks when
  the original directory returns. See [local storage](../guides/local-data.md).

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Existing client and replacement directory | before fix | failed | A live client listed an unrelated empty registry and saved a synthetic profile to it. Storage still reported ready. |
| Same reproduction | working tree | passed | Real daemon and SQLite, synthetic profiles. Both operations failed safely, the unrelated file stayed byte-identical and the original profile returned after restoration. |
| History, state, storage and recovery | working tree | passed | 133 tests in ten suites with real filesystem replacements and local HTTP. Resource probes used fixtures. |
| State checks, history and policy calibration | working tree | passed | 76 tests, including a deferred filesystem reading that resolved after a directory swap. Orbit type checking passed. |

## Next / open issues

The checks detect directory changes at access boundaries. They do not support moving an
active database or mounting a second installation over an existing daemon.
