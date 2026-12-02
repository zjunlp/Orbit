# Recover benchmark preparation reads and preserve operation identity
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Make benchmark preparation recoverable when reads fail, and keep controls and delayed replies
attached to the selected preparation. Improve form readability on desktop and narrow screens.

## Changes
- Add explicit catalog/status refresh, retry and dated retained-data feedback.
- Require a matching preparation record before cancellation or continuation; expose unknown families and records.
- Keep delayed submissions/cancellations from changing a different view; prevent duplicate clicks.
- Improve the existing source/input/result layout without changing the preparation backend.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Source review | `37c81fa` | passed | Initial catalog failure has no retry; missing/mismatched status still exposes cancellation; delayed submit writes the current URL |
| Browser reproduction | `37c81fa` | passed | Explicit mismatched-record fixture exposed a cancel button before the fix; the regression failed as expected |
| Intermediate full verify | working tree | failed, corrected | Live-browser fixture needed a separate non-null recipe assertion; production types were unchanged |
| Focused rendering checks | working tree | passed | Two existing preparation description/access-boundary checks |
| Chromium regressions | final working tree | passed | Eight explicit API/Run fixture workflows: missing/mismatched identities, catalog/status recovery, draft preservation, duplicate/late operations, cleanup gating and 320/390px themes; no unexpected requests or page errors |
| Real built Web | final working tree | passed | Isolated daemon and one manual-only preparation Run per check, actual missing-input response, refresh/reload, confirmed cleanup/released lease and no evaluations, downloads or registrations. Final responsive refinement rechecked |
| Screenshot review | final working tree | passed | Desktop and both narrow-screen themes inspected; result moved before inputs, stale location wording corrected and mobile nested padding reduced for long native-setup instructions |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,015 tests (49 scripts + 1,570 Orbit + 396 Web), 54 conditional skips and production builds |
| New benchmark/Docker/GPU/model validation | working tree | not_run | Only preparation Web behavior changed. The real manual-only preparation does not establish native runtime or benchmark validity |

## Next / open issues
Continue auditing combined service-resource advice and benchmark descriptions.
Preparation submission still uses its existing backend API; no new durable request-identity protocol was introduced.
