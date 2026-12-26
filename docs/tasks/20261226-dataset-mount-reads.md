# Reuse parsed dataset paths during scheduling
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce repeated parsing when many queued Runs need a dataset.

## Changes
Keep one copy of the last registry text and its validated name and path pairs. Reuse the pairs only for identical text. Check the directory at each lookup and leave registration reads and writes unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Scheduling | before and after | passed | With a real scheduler and SQLite, simulated CPU saturation and 256 queued Runs, 64 datasets took a median 30.1 ms instead of 109.2 ms. Queue order and reasons matched. |
| Registration updates | working tree | passed | 80 focused tests and independent comparisons checked replacements, equal-length edits with identical timestamps, missing directories and manual updates. |

## Next / open issues
Retaining the text and paths cost approximately 125 KiB for 128 synthetic datasets.
