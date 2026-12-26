# Preserve local settings when a record cannot be decoded
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid selecting a different directory or rewriting damaged data when another setting changes.

## Changes
Read configuration, sampling settings and private records as strict UTF-8. Reject invalid path strings, keep diagnostics short and explain how to preserve the original files and SQLite sidecars in the [storage guide](../guides/local-data.md).

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Isolated CLI | working tree | passed | Four damaged configurations stayed byte-for-byte intact. Unicode paths and a correctly encoded replacement character remained usable. |
| Registry and sampling checks | working tree | passed | Seven registry types rejected malformed bytes. Invalid sampling paths and large unknown keys produced bounded messages. |
| Stopped home restore | working tree | passed | A disposable npm and pip replay retained the latest change with the home and WAL together. A database-only control opened with older data. |

## Next / open issues
No customer data or external storage was used.
