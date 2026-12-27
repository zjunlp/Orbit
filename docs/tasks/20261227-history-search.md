# Search large evaluation plans and read-only history
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Keep literal search consistent across writable and read-only connections without scanning a large plan for every repeated query.

## Changes
- Register the search predicate on both connections. Reuse searchable fields with the existing bounded summaries on the writer.
- Fold the query once and extract only the methods array for uncached rows. Transactions read their own database snapshot.
- Let SQLite decode legacy JSON with lone surrogates on every search. A cached summary then returns the same matches as a read-only connection.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Read-only search | 02c80f89 | failed | SQLite reported a missing orbit_contains function. |
| SQLite history tests | working tree | passed | Checked literal punctuation, case, methods, missing names, paging, writes, read snapshots and rollback. |
| Synthetic large plans | working tree | passed | Compared cold and repeated searches over 60 Jobs with 2,000 planned samples each. Both paths improved and returned matching results. |
| Unicode comparisons | working tree | passed | Checked 22 fixture names and 37 terms across cold, partially loaded, fully loaded and read-only histories. |

## Next / open issues
Search data stays in memory with the existing summary limits. There is no schema change.
