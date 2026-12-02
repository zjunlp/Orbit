# Keep policy calibration bound to the selected sample file
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Prevent a pending or failed replacement file from submitting an older policy sample plan.

## Changes
- Clear old sample inputs immediately, ignore obsolete/closed-dialog reads and reuse existing sample-plan parsing.
- Bound imports to 1 MiB and 2–5 episodes (or the lower batch limit), show the filename/order/digest and validate budget/name before submission.
- Keep dialog actions visible on small screens; reject invalid ordinary task/seed counts and describe the solve/verify/rescore work accurately.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Reproduction | `51d1423` | passed | Delayed replacement left Start enabled with the previous plan |
| Chromium | working tree | passed | 14 catalog/calibration flows with explicit API fixtures and controlled File reads: latest-file ordering, failed/oversized/cleared imports, closed dialogs, invalid budget/name/count, exact request recovery and 320px light/dark layouts |
| Narrow dialog regression | working tree before layout fix | failed | Expanded plan review moved Start outside the viewport; scrollable content and fixed actions corrected the reproduced case |
| `pnpm verify` | working tree | passed | 2,092 tests (49 scripts + 1,641 Orbit + 402 Web), 54 skipped; format, lint, types, boundaries and builds passed |
| Real policy inference | working tree | not_run | This changes Web input handling and layout; browser requests use explicit fixtures, with no model or Docker execution claimed |

## Next / open issues
The daemon remains responsible for complete plan/digest and policy admission validation.
