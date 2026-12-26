# Preserve worker bundle permissions and clean up read-only transfers
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep the uploaded code revision and the selected cache entry consistent after mode
changes. Avoid a failed second upload when a directory inside an archive is read-only.

## Changes
- Use cluster protocol 4 and a separate bundle key covering POSIX modes, root and
  subdirectory entries, contents, symlink targets and hard links within the tree.
  Re-read the content on verification. Existing cache directories remain in place.
- Discard duplicate and rejected transfers through the held directory descriptors.
  Restore permissions after moving a read-only solve result between parent directories.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Cluster and input suites | working tree | passed | 200 tests across 12 suites with real tar, local SQLite, loopback workers and execution doubles. Included protocol mismatch and replaced directories. |
| Concurrent HTTP uploads | working tree | passed | All four combinations of writable and read-only root and child directories returned two 200 responses. Bad hashes returned 400. No staging remained. In-process worker with synthetic files. |
| Full tree rereads | working tree | passed | Four local samples each. Median wall time for 4,000 small files went from 970 to 355 ms. For 1,024 files of 32 KiB it went from 377 to 188 ms. |
| CPU Docker | working tree | passed | Three cases on separate loopback daemons, including record replay, restart and remote evaluation. |

## Next / open issues
Finish remote work before upgrading both sides. A new upload may require additional cache
space. Cross-host networking and systems without procfs were not exercised.
