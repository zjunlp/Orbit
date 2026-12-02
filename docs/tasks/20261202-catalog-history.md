# Preserve catalog evidence across retained benchmark history
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Keep older calibration and method evidence visible when later jobs use other benchmarks or settings.

## Changes
- Read all retained jobs for currently registered benchmark names through the existing store, excluding unrelated registrations before decoding and summarizing.
- Build catalog and compatibility from one scoped history read; preserve matching-settings checks and the five-report limit per calibration kind.
- Reuse existing summary generation for historical and paged lists; document retention, setting matching and the displayed report limit in the onboarding guide.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Reproduction | `cddc3b9` + regression tests | passed | Older matching calibration disappears behind 10,001 other settings; unrelated benchmark jobs hide calibration/method counts and compatibility evidence |
| Initial fixture | working tree | failed | The new synthetic CLI method omitted required auth metadata; corrected before reproducing against the original service |
| Regression tests | working tree | passed | 77 service/catalog/history tests with explicit synthetic jobs; no execution claims |
| `pnpm verify` | working tree | passed | 2,098 tests (49 scripts + 1,647 Orbit + 402 Web), 54 skipped; format, lint, types, boundaries and builds passed |
| Real Web/API history | working tree | passed | Built Chromium UI and real API read a retained CPU tutorial calibration behind 10,001 explicit metadata-only Jobs; scoped count/report retained, mobile reload and evaluation link passed, no browser writes or new Runs, no active leases |

## Next / open issues
Agent-wide usage, configuration revision lists and lineage parent discovery retain their existing recent-job limits.
