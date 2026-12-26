# Reuse the Run lookup statement
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Spend less time preparing the same query when handling many Run IDs.

## Changes
Prepare the ID lookup once per Store connection. Read from SQLite through the transaction guard on every call and release the statement on close.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite | before and after | passed | 4,096 reads over 2,048 synthetic Runs on a WAL database took 215 ms and 131 ms respectively. Read-only connections took 208 ms and 131 ms. |
| State changes | working tree | passed | Verified mutations, rollback, deletion, remote synchronization state and closing the connection on temporary databases. |

## Next / open issues
These measurements cover local reads only.
