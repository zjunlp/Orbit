# Avoid caching fresh file contents within one timestamp tick
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Do not reuse earlier contents after an immediate same-size rewrite on local Linux storage.

## Changes
Only insert a file digest into the existing caches when its change time predates the traversal by at least 20 ms. Keep subsequent version checks and entry limits. This adds no sleep or extra filesystem request.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Immediate rewrites | before and after | passed | Two independent comparisons of 500 equal-length rewrites per path on local Linux found stale entries before the change and none afterwards. Both retained versions of the input reader were exercised. |
| File reads | working tree | passed | Stable files reused the existing cache. A newly updated 32 MiB file needed a second read before reuse. Changes during a long read were still rejected on the current reader. |
| Focused validation | working tree | passed | Input pin and identity tests, type check and Biome passed. |

## Next / open issues
Filesystems with second-resolution timestamps or clocks out of sync with the reader can exceed the window. A cache cannot guarantee a consistent snapshot during concurrent writes.
