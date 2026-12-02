# Keep catalog evidence tied to its benchmark registration
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Prevent changed or removed registrations from inheriting obsolete task coverage or late adapter replies.

## Changes
- Bind the existing listing cache to registration creation and execution settings; keep discovery-label edits inexpensive.
- Invalidate successful registration writes and removal; skip superseded queued checks and ignore obsolete success/failure replies.
- Reject calibration discovery if its registration changes before submission; retain the current catalog evidence.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression reproduction | `65bc2c7` | passed | Seven new cases fail as expected for changed paths/adapters/settings, late replies, obsolete queued checks and calibration discovery; discovery-label control passes |
| Focused checks | final working tree | passed | 66 service and registration tests, including changed configurations, late success/failure, obsolete queued checks, rejected/committed writes, API removal, label edits and calibration discovery races |
| Actual adapter/API/built Web | final working tree | passed | Isolated daemon and development adapter: replace registration while a real listing process waits, retain only replacement tasks, edit labels without another adapter call, then delete/recreate. No Runs, jobs or leases created; daemon/browser stopped |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,054 tests (49 scripts + 1,606 Orbit + 399 Web), 54 conditional skips and production builds |
| New Docker/GPU/model/native benchmark calibration | working tree | not_run | Registration cache/discovery correction; explicit fixtures and the actual development adapter do not establish native benchmark validity |

## Next / open issues
In-place file changes still use explicit rechecks or the listing TTL. Discovery-label changes do not change execution settings.
Continue reviewing the scope of historical calibration and method evidence after registration changes.
