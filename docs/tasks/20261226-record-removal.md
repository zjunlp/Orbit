# Preserve replaced directories while cleaning evaluation records
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Remove only the original files after a committed deletion, including when a filesystem
immediately reuses an inode. Keep the local service responsive during large deletions.

## Changes
- Hold open directories during creation, redaction and removal. Detect descriptor pressure
  before deleting records and close reservations on both failure and success.
- Traverse through directory descriptors in batches, preserving raw filename bytes. Return
  the affected path if an open subtree changes. Only permission failures can use the
  offline Docker helper, which now requires an existing bind source.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Immediate replacement | before and after | passed | The original check missed 20 of 20 same-name replacements. The new check missed none. Failed staging and Job deletion retained unrelated files. |
| Nested replacement | before fix | failed | A retry by name could clear a new output directory. |
| Mid-batch replacement | working tree | passed | With 128, 129 and 255 children, the replacement survived and the response included the directory in leftovers. |
| File checks | working tree | passed | Five targeted tests with local files and an explicit Docker lookup double. Includes links, non-UTF-8 names and a directory exchanged mid-delete. |
| Open file limit | working tree | passed | Temporary process limited to 128 descriptors. Fourteen selections of 40 to 210 directories either completed or retained all records and files. No descriptor growth after SQLite warmup. |
| Deep trees | working tree | passed | With a 1,024 file limit, 984 directories ten levels deep were removed and 990 were refused before commit. With a 64 file limit, 20 directories thirteen levels deep were removed. |
| Local timer delay | working tree | passed | With 12,000 files, maximum delay fell from 185–189 ms to 6–9 ms. Total time rose to 219–233 ms. Synthetic files with SQLite on one host. |
| CPU Docker | working tree | passed | Two checks with a local image, read-only output, a missing bind source and a path containing quotes, a comma and a colon. The external link target survived. |

## Next / open issues
The extra descriptor usage scales with the number of existing directories. Very deep
trees or concurrent open files can still exhaust the limit during cleanup. See the
[storage guide](../guides/local-data.md#when-a-deletion-leaves-files-behind).
