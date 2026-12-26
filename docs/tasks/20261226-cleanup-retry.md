# Limit repeated cleanup work for blocked Runs
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Avoid checking every Docker resource and rewriting the same process log on every scheduling
pass while a Run waits for a registry repair or repeated resource removal fails.

## Changes

- After a resource failure, allow the next pass to retry immediately. Subsequent failures
  delay that Run by 3, 6, 12 and then at most 15 seconds. The delay lives only in memory.
- When only a registry blocks cleanup, check its metadata once per waiting pass across
  Runs. A change wakes the retry on that pass. Recheck after 15 seconds even without a change.
- Explicit reconciliation wakes delayed retries in the existing background pass. Every
  attempt checks resources again before releasing a lease. Successful checks are never cached.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| 20 passes at three-second intervals | before fix | failed | Each persistent failure triggered 20 queries each for containers, networks, volumes and snapshots. A damaged Agent registry caused 20 log rewrites. |
| Same probe | working tree | passed | Four queries per resource type for either damaged registry, seven for failed snapshot inspection. Agent registry damage caused four rewrites. Each scenario produced one failure event before and after the change. |
| Focused tests | working tree | passed | 228 tests in 15 suites covered repair, fresh removal failure, neighbouring Runs, explicit reconciliation, shutdown and restart. |
| Formatting, types and dependencies | working tree | passed | Biome on edited files, Orbit TypeScript and workspace boundary checks. |

## Next / open issues

The probe uses real temporary SQLite, registry files and log filtering with synthetic data,
a controlled clock and explicit Docker and host doubles. It measures calls, not Docker latency.
