# Require completed measurements before suggesting less RAM
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Keep benchmark resource advice from recommending a smaller memory budget based on failed,
missing or unsampled execution evidence. Preserve useful increases and explain withheld reductions
through the existing CLI/Web resource usage path.

## Changes
- Require every included attempt to succeed with positive samples/RAM peaks and at least two distinct Run IDs before suggesting a lower budget; retain existing headroom, increases and OOM advice.
- Surface the withheld-reduction reason through the existing CLI/API/Web notes and omit it from suggested resource edits. No allocation or file-writing behavior changes.
- Correct benchmark resource documentation and bundled skill guidance, including the previously outdated GPU-exclusive-only description.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production advice reproduction | `1233863` | passed | Explicit synthetic records reproduce inappropriate reductions in all three cases; no real workload result claimed |
| Initial regression tests | `1233863` + tests | failed (expected) | Eight cases reproduce failed/cancelled/lost, incomplete/zero-sample, duplicate and CLI reduction bugs; two controls already pass |
| Targeted regression tests | working tree | passed | 56 cases across RAM evidence, existing benchmark behavior and GPU feedback; explicit synthetic records |
| Browser | working tree | passed | Real Chromium with explicit API/Run fixtures and production advice; withheld reduction visible on mobile, existing GPU sizing/search/refresh/copy behavior retained; screenshot reviewed |
| Real Docker measurements | working tree | passed | Isolated daemon doctor, four bounded CPU Runs (two fail, two succeed), sampled memory, confirmed cleanup/release and empty ledger. Only the two successful Runs produce the reviewable reduction; mixed/failed evidence retains the request. No GPU/model/network activity |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 1,989 tests passed (49 scripts + 1,544 Orbit + 396 Web), 54 conditional skips and production builds |

## Next / open issues
Continue reviewing resource evidence and benchmark workflows. Sampling is not a guarantee for
different inputs/models; generated suggestions remain manual review only. No allocator or telemetry
contract changed, and the real check is a bounded development fixture, not a benchmark score.
