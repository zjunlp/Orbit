# Enforce the declared review budget while streaming files
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Stop a replaced or growing input from consuming more I/O than the original file selection.

## Changes
Check the descriptor against the reviewed file before reading, cap each read at the
remaining size and recheck the path at completion. Retain the descriptor budget and
the original order of the JSON entries used by existing input pins. Stream the digest
without retaining a second copy of a large file list.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Replacement and growth | working tree | passed | Five local file-change cases around open and read. A 7-byte input replaced with 32 MiB no longer caused a 32 MiB read before rejection. |
| Concurrent readers | working tree | passed | 32 synthetic reviews with a 64-descriptor limit peaked at 34. Verified recovery after 64 failed opens, read boundaries and persisted digest order. |

## Next / open issues
Unpinned sources still stream to EOF. Stop editing large inputs while submitting them.
