# Keep project snapshots and patches consistent
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Capture only project files and base the recorded changes on the workspace given to a Run.

## Changes
- Resolve the selected working directory. Reject Orbit storage visible in the file list,
  the current commit or the first Run log. Allow an ignored storage directory.
- Reuse prepared directories and settle each bounded copy batch before rollback. Skip
  submodules and stale children under a replaced directory.
- Use the copied tree with a private Git index and object directory. Stream a private
  binary-capable patch with a 256 MiB limit and mark incomplete output.
- Fix the patch path prefixes regardless of Git display settings. Preserve complete
  UTF-8 characters at the preview limit and propagate incomplete output to readers.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Git fixtures | before fixes | failed | Later edits changed the patch. A linked root, file replacements, local state and non-UTF-8 data exposed mismatches. |
| Snapshot and submission suites | working tree | passed | 200 tests in 11 files, including Git replay, ignored and previously tracked state, failed copies and index preservation. Typecheck and Biome passed. |
| Patch and record reads | working tree | passed | 57 tests, including a local Git prefix override, an incomplete patch and a split UTF-8 character. |
| Real CPU Docker | working tree | passed | Three isolated cases using a cached image covered ordinary execution, a linked empty working directory, failure evidence and cleanup. |
| Temporary Git repositories | working tree | passed | Median of five captures of 4,002 files fell from 1,683 to 522 ms. A 48 MiB text change raised peak Node RSS by 26 MiB versus 169 MiB previously. A 260 MiB input produced the limit marker. |

## Next / open issues
Capture reads files over time. The source tree can change between copies. The memory
measurement excludes Git child processes.
