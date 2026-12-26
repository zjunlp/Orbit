# Keep folder paths, ordering and totals consistent
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Allow a folder name copied from a move command to find the same Runs. Keep children under their parent even when a sibling shares the same prefix.

## Changes
Use the normalized destination in move output. Accept trailing slashes after named folders in Run queries. Share one folder tree between the CLI and Web. Update each ancestor's totals while traversing the path and sort descendants before same-prefix siblings.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Isolated CLI and daemon | working tree | passed | A synthetic Job with 12 Runs retained its parent totals, and both child and parent paths with trailing slashes selected the same Runs. Empty assignment remained unfiled. |
| Shared display helper | before and after | passed | For 5,000 synthetic folders, median CLI formatting fell from 665 to 20 ms and Web aggregation from 669 to 15 ms. Independent comparison of 1,930 nodes verified order, totals, punctuation, Unicode and deep paths. |
| Focused suites | working tree | passed | 22 CLI tests and 42 tests covering the shared helper and its callers. |

## Next / open issues
The measurements exclude network latency and browser rendering.
