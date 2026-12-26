# Reuse live task sets and compare stored overrides directly
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid rebuilding the same task set across live methods and recalculating per-task digests when comparing Jobs.

## Changes
Share one task set and fallback digest within each live Job. Read saved entries per method. Compare deserialized resources and prompts by value. Retain all persisted identities and conditions.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite with synthetic methods | before and after | passed | For two Jobs with 500 tasks and 64 pending methods each, warm history reads fell from 6.14 to 2.22 ms with recorded task sets and from 22.73 to 2.70 ms without them. |
| Comparison checks | working tree | passed | 96 mixed report and live cases, plus stored optional fields, empty overrides, changed prompts and device counts. 32 focused tests and type checks passed. |

## Next / open issues
These are local history reads. Scheduler behavior and report contents are unchanged.
