# Reconstruct Git patches from the captured workspace
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep captured files and replayed patches consistent across Git index layouts. Avoid
publishing index files or refreshing staged content in the user's repository.

## Changes
- Populate a fresh private index from the selected copy, including tracked files
  matched by ignore rules. Disable split and sparse index creation in that index.
  Restore staged gitlink IDs separately without copying submodule contents.
- Let Git choose the empty tree for repositories without a commit. Reject filenames
  that cannot be represented as UTF-8 and preserve symlink target bytes.
- Use `git --no-optional-locks status` for benchmark fingerprints. Derive the description
  suffix from all tracked changes and the dirty flag from the selected directory.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Temporary repositories | Before fix | failed | Hidden edits and sparse omissions were absent from the patch. A split index created another shared index. An unborn SHA-256 repository failed. Invalid path bytes silently lost files. |
| Benchmark fingerprint | Before fix | failed | Changing only a tracked file's timestamp let Git describe rewrite the original index, even with optional locks disabled. |
| Git 2.34.1 fixtures | Working tree | passed | Replayed edits, sparse omissions and unborn repositories. Checked ordinary and split index bytes, object counts, gitlink changes, filter failures and raw symlink targets. |
| Gitlink transitions | Working tree | passed | An index initialized from HEAD accepted the patches for file and directory conversions in both directions using `git apply --cached --check`. |
| Snapshot suite, Orbit types and Biome | Working tree | passed | 29 tests. Vitest ran in a temporary home outside the sandbox after the sandbox blocked Git subprocesses. |

## Next / open issues
Git can refresh modification times on existing shared indexes and reused objects.
Reusing objects avoids compressing unchanged data again. A sparse checkout records
omitted tracked files as deletions so the patch reproduces the selected workspace.
