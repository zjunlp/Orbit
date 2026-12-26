# Check workbench recovery by main frame navigation
branch: fix/review-recovery · status: completed · updated: 2026-12-27

## Goal
Detect unintended page reloads and verify manual recovery when a browser repeats an asset request.

## Changes
- Assert interception of the failed entry asset, a single initial navigation, no API reads, the original URL and one more navigation on explicit reload.
- Keep the Resources module unavailable across requests until the explicit reload. Verify the error message, navigation, short-viewport recovery and restored page.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Asset count | 72096d6d | failed | A duplicate asset request reproduced the two-versus-one assertion from CI. |
| Chromium with isolated daemon | working tree | passed | The recovery checks passed with a duplicate asset request. An injected page reload failed the navigation assertion as intended. |
| Lazy module | 5229c787 | failed | CI timed out waiting for the Resources error. An extra request consumed the single failure and reproduced the timeout locally. |
| Lazy module | working tree | passed | Real Chromium and an isolated daemon showed the error and recovered on reload with both single and repeated requests. |

## Next / open issues
CI did not log individual requests. The local duplicate requests are controlled reproductions.
