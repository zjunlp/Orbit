# Document interrupted destination cleanup
branch: refactor/orbit-smoothness · status: completed · updated: 2026-12-27

## Goal
Help users distinguish interrupted destination staging files from Orbit's persistent local state
without encouraging deletion during an active download or export.

## Changes
- Document a safe inspection command for old `.orbit-*.tmp` files.
- Require stopping the writer and checking the destination before removing a candidate.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Documentation review | working tree | passed | Updated `docs/guides/local-data.md` with bounded, manual cleanup guidance. |

## Next / open issues
None.
