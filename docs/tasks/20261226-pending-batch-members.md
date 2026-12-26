# Read pending members when rejecting a batch
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid decoding every Trial in the Job when one batch cannot start.

## Changes
Use the existing Job index to select pending members in Trial ID order. Recheck the stored batch ID so a stale submitted list does not determine which members fail.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite comparison | before and after | passed | 198 cases including cross-Job batch names and mixed states |
| Focused checks | working tree | passed | Batch, store and report suites passed |

## Next / open issues
The query still scans the indexed Job for matching pending members.
