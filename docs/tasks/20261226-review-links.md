# Keep shared report links on the intended revision
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Prevent ambiguous report links from opening evidence for the wrong revision.

## Changes
- Evaluations, Trials and Runs accept a single positive decimal revision within the
  safe integer range. An invalid selection never requests a report body.
- Back links keep all supplied report values and review filters. The version picker
  resolves duplicates only when the reviewer chooses a version or current results.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Duplicate report parameters | before fix | failed | Chromium opened r1 from a Run with both r1 and r3. The Trial back link also dropped r3. |
| Report workspace and Run notes | working tree | passed | Isolated Vite and Chromium with synthetic data. Covered direct links, malformed revisions, selection, Back, pinned evidence and draft protection. |
| Targeted Web checks | working tree | passed | Biome, typecheck and 38 tests across inspection, review, report delivery and routes. |

## Next / open issues
No live daemon or workload was used. Existing single-version links are unchanged.
