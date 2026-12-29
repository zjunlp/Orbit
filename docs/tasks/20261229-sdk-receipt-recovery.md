# Recover accepted Jobs after a receipt write failure
branch: fix/orbit-review-regressions · status: completed · updated: 2026-12-29

## Goal
Let callers recover an accepted submission if writing its local receipt fails.

## Changes
Raise `EvaluationError` with the original ticket, request ID, Job ID and chained I/O error
when saving an acknowledgement fails. Document how to resume each kind of ticket.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Python SDK suite | working tree | passed | 97 tests including explicit CLI doubles for submit, wait and checkpoint recovery. |
| Offline CPU tutorial | working tree | passed | Real CLI, daemon and Docker. Injected ENOSPC only at receipt write. Both direct ticket recovery and checkpoint resume recovered the sole Job with cleanup complete in their isolated histories. |

## Next / open issues
Keep the original request identity during recovery. A fresh evaluation can create a new Job.
