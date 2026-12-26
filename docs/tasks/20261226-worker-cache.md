# Publish SSH worker cache files without nested uploads
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep retries from depositing a second copy of the worker or Node runtime in a conflicting
directory or link on every failed connection.

## Changes
- Check the remote home, managed directories and digest target before hashing or uploading.
  Reuse a complete file and repair damaged content or lost runtime execute permissions.
- Stage and clean up relative to the opened cache directory. Check it again before publication
  and use Linux `mv -T` so a destination directory can never absorb the temporary file.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Two retries in a temporary home | Before fix | failed | A directory at the digest path, including a linked directory, accumulated two uploads. |
| Same local shell via an SSH double | Working tree | passed | Both paths rejected before upload. A regular deployment reused one complete file. |
| Worker cache and SSH suites | Working tree | passed | 15 tests including concurrent uploads, a FIFO, links and directory replacement during transfer and publication. |
| Live SSH | Working tree | not_run | Verification used local shell commands and disposable directories only. |

## Next / open issues
Inspect existing cache conflicts on the remote host before retrying. Orbit leaves their contents intact.
