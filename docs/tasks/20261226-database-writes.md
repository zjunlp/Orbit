# Keep Run changes atomic under storage failures
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Retain the original SQLite error, prevent partial Run changes and keep optional folder
measurements from terminating the daemon.

## Changes

- When SQLite has already rolled back the entire transaction, skip the redundant rollback.
  Block further Store access until the transaction callbacks have unwound.
- Write a Run and its corresponding event in the same transaction. Continue notifying
  listeners only after the outer commit. Transfer nested callbacks in order without using
  an unbounded function argument list.
- Snapshot IDs and creation times for pending size measurements. Check the directory and
  Run again after the filesystem walk. Leave missing measurements for a subsequent start
  and report a persistent write problem once.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Large nested transaction | working tree | passed | 150,000 callbacks previously exceeded the argument limit. All run in order after commit. |
| Real SQLite fixtures | before fix | failed | Five cases reproduced a lost SQLITE_FULL error at two transaction depths, a partial write after nested rollback, a missing event and an unhandled measurement failure. |
| State, cleanup and recovery | working tree | passed | 208 tests across 12 suites. Temporary databases used page limits, read-only mode and an aborting trigger. Resource checks and execution used doubles. |
| Process start | working tree | passed | [Native command handoff](20261226-process-start.md) also exercised a real SQLite failure on the startup event. |

## Next / open issues

The fixtures constrain SQLite without exhausting a host filesystem. Permissions and
available space still need to be restored before subsequent writes can succeed.
