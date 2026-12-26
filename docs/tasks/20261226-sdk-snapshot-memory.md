# Release candidate bytes between SDK snapshot checks
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep snapshot memory close to the source size.

## Changes
Request the remaining bounded file size and one overflow byte per read. Release the recursive walker after traversal and the write buffers before rereading source and destination. Keep the short read loop, limits and both digest comparisons.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Python allocation traces | before and after | passed | For one 16 MiB file, peak snapshot allocations fell from 64 to 16 MiB. A separate 64 MiB case fell from 256 to 64 MiB. Checked 500 small files as well. |
| SDK and cross-language checks | working tree | passed | 91 SDK tests. Compared short reads, truncation, modified files, permissions, links and digest parity with TypeScript. |

## Next / open issues
Snapshot verification still reads the source twice and the destination once.
