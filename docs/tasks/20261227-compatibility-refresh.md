# Wait for independent workspace reads in browser checks
branch: fix/review-recovery · status: completed · updated: 2026-12-27

## Goal
Check evaluation readiness, report reads and recovery from failed refreshes in any response order.

## Changes
- Wait for the refresh control to become available after the independent reads settle. Keep the separate check with Agent compatibility held open.
- Hold the task listing while checking an external policy. Confirm Start is disabled until the listing arrives, then check that it is enabled.
- Wait for both the version index and the pinned report before counting refresh requests. Load folders and evaluations alongside Runs before simulating a failed reread.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic HTTP | 62572d57 | failed | A task listing delivered 350 ms later reproduced the failure with unchanged external policy guidance and another failure after a compatibility error. |
| Chromium with independent reads delayed | 62572d57 | failed | The report count could run before both requests started. A failed reread could precede the first folder or evaluation response. |
| Configuration checks | working tree | passed | Four runs delayed tasks, profiles, Agents and compatibility separately. Each checked Start before and after a held task response. |
| Report and Run checks | working tree | passed | Delayed each report request separately by 350 ms and both lists by 850 ms. Original request counts and stale data assertions passed. |

## Next / open issues
These browser checks use fixture responses without starting a real evaluation.
