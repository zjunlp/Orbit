# Reuse verified solve inputs across retries
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Bound the disk space used by portable solve inputs even when an adapter mounts the entire staging tree.

## Changes

- Stage read-only inputs beside the Trial directory, keyed by the ordered content digests.
- Verify the published copy before reuse. Refuse changed content and hard links.
- Remove temporary copies on errors and reclaim the Trial's input directory when the Trial finishes.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Full-tree mount fixture | before fix | failed | Six retries grew a single input to 64 files by including earlier copies. |
| Portable staging and retry suites | 7e879065 + changes | passed | 68 tests with real temporary files, HTTP and SQLite. Covered stable digests, tampering, remapping and cleanup. SSH and container execution used explicit fixtures. |

## Next / open issues

No cross-host transfer was run. The primary still retains the inputs needed for verification.
