# Skip repeated reads of unchanged evaluation details and pending waits
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid reloading a long Trial history on each poll while preserving the current cleanup and lease checks.

## Changes
Scope conditional reads to one daemon, view, selection and SQLite change count. The Web keeps the response and Trial progress in memory for that selection. The daemon remembers up to 256 confirmed pending Jobs. Writes invalidate both optimizations. Transactions bypass them.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite and HTTP routing | working tree | passed | Unchanged, modified and deleted Jobs, other views, fresh daemons, rollbacks and independent connections. |
| Synthetic history | working tree | passed | With 10,001 Trials, the median of five warm unchanged detail reads went from 144 ms and 3,828,508 body bytes to 0.26 ms with no body. Modified Runs still triggered full responses. |
| Pending waits | working tree | passed | 3,462 differential checks included external commits and rollbacks. A synthetic 30,001-Trial pending wait fell from about 617 ms to under 1 ms. |
| Built CLI, daemon and Chromium | working tree | passed | 5,000 synthetic Trials. First load, unchanged refresh, folder move and second unchanged refresh returned 200, 304, 200 and 304. Focus survived and browser storage held no Trial evidence. |
| Long history browser suite | working tree | passed | Synthetic API. Repeated 304 responses did not scan the full Trial array in list or detail views. |

## Next / open issues
A write elsewhere in the database can still force a fresh read. Timing measurements use synthetic local histories.
