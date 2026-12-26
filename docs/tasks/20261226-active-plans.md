# Share plans across interleaved evaluations
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid reloading and freezing a full Job document whenever the Trial machine switches Jobs.

## Changes
- Retain up to 16 recently accessed immutable plans and four million serialized
  characters (4 × 1,024²). A larger plan stays alone for consecutive Trials.
- Invalidate the affected plan on write and deletion. Transactional plan reads and
  read-only connections still bypass reuse. Editable Jobs remain independent.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Interleaved reads | before fix | failed | Switching Jobs discarded the previous frozen plan. |
| SQLite and benchmark suites | working tree | passed | 349 tests including size and count eviction, updates, rollback, independent readers, cancellation and deletion. |
| Two synthetic Jobs, 4,096 tasks each | before and after | passed | 480 alternating reads returned two plan objects after the change, down from 480. Median of five 96-read groups fell from 81.26 to 0.08 ms. |
| Concurrent cancellation | working tree | passed | Four synthetic Jobs with 4,096 pending Trials in total. Compared to forcing one cache slot, full loads fell from 260 to 12. Median of three cancellations changed from 981 to 882 ms. Report publishing was stubbed. |

## Next / open issues
Serialized length bounds the stored plan content. JavaScript object overhead and the
memory used by active requests vary. These measurements exclude model execution.
