# Reuse the default taxonomy for uniform task lists
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep cached catalog and compatibility reads fast on large task lists.

## Changes
When a nonempty list has no task overrides or legacy domains, reuse the default taxonomy with the known count. Preserve the distinction between unknown and empty lists.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Focused tests and independent comparison | working tree | passed | 44 tests and 1,386 generated inputs with identical results. |
| Manifest adapter and in-process HTTP | before and after | passed | With 10,000 synthetic tasks, median catalog time fell from 42 to 6 ms and compatibility with twelve agents from 39 to 5 ms. |

## Next / open issues
The initial adapter listing is unchanged.
