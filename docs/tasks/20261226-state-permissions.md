# Check state write access before submission and finish shutdown on read-only disks
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep a failed submission from leaving a record directory. Ensure a daemon can stop serving when the disk loses write access.

## Changes
Check permission before using cached capacity, after a probe and before creating a record tree. Distinguish inaccessible and missing data disks. Close services before removing the endpoint and lock. A second stop can retry just the cleanup.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Permission changes | before fix | failed | Late loss of access left an empty runs tree. Failed endpoint removal kept the HTTP server listening. |
| SQLite and loopback HTTP | working tree | passed | Local and worker submissions left no new directories. Existing manual Runs could be read and cancelled. Host tools and resources were simulated. |
| CLI subprocess | working tree | passed | Read-only shutdown reported incomplete cleanup. After access was restored, a restart reclaimed the stale lock. Normal shutdown removed the endpoint, lock and SQLite sidecars. |

## Next / open issues
Restore write access to the original state directory before restarting.
