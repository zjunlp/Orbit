# Recover historical evaluation comparisons
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Adjust historical comparison selections and inspect saved conditions without repeated full-detail downloads or losing results on read failure.

## Changes
- Return already-read saved jobs with comparison results; keep older replies without metadata compatible.
- Replace the recent-job picker with removable selected cards and a selection-preserving return to searchable history.
- Add dated refresh recovery, cancelled obsolete reads, explicit 40-job Web bounds, six-request legacy condition reads and mobile/keyboard support.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Browser reproduction | `4dc1874` | passed | Historical selected job had no removal control |
| Initial formatting | working tree | failed, corrected | Scroll-region accessibility suppression belongs on its tabindex attribute |
| Comparison unit tests | working tree | passed | 113 service, statistics and token-accounting checks |
| Chromium | final working tree | passed | Five explicit API-fixture flows: historical/duplicate/deleted selections, first and refresh failure, legacy condition retry bounded at six requests, 40-job guard and selection handoff; reviewed long names and 320px light/dark tables |
| Initial `pnpm verify` | working tree | failed, corrected | Existing token-render fixture mocked the removed recent-job read; it now supplies complete comparison and legacy-condition read states |
| Final `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,070 tests (49 scripts + 1,621 Orbit + 400 Web), 54 conditional skips and production builds |
| Actual daemon / API / CLI / built Web | final working tree | passed | Retained tutorial comparison includes matching saved metadata and statistics; no separate detail/list read, selection handoff and removal work; twelve prior cleaned-up Runs unchanged, zero active leases |
| New experiment execution | working tree | not_run | Read-only comparisons use retained tutorial evidence; browser fault injection is explicitly synthetic |

## Next / open issues
Web selection bounds do not alter CLI/API comparison limits. Legacy daemons still require separate condition reads; comparison statistics and saved-condition semantics are unchanged.
