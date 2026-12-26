# Stream score entries when rebuilding SDK history
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid a second list of samples when reading historical results without prefetched evidence.

## Changes
Feed report entries directly into trial conversion. Derive cleanup completion from the converted outcomes, retaining the deliverability check and skipping pending entries.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Python SDK | working tree | passed | 91 tests including historical results and cleanup. |
| History comparison | before and after | passed | Pending, missing and explicit cleanup values matched across 960 synthetic cases. A synthetic 50000-entry report used 104 instead of 129 MiB peak RSS and took 255 instead of 345 ms at the median of seven processes. |
| CPU evaluation | working tree | passed | Read the same completed evaluation from a real daemon with and without prefetch. Membership and cleanup matched. |

## Next / open issues
The returned trial list stays in memory.
