# Check workbench recovery by main frame navigation
branch: fix/review-recovery · status: completed · updated: 2026-12-27

## Goal
Detect unintended page reloads even when the browser repeats a request for an entry asset.

## Changes
Assert interception of the failed asset, a single initial navigation, no API reads, the original URL and one more navigation on explicit reload.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Asset count | 72096d6d | failed | A duplicate asset request reproduced the two-versus-one assertion from CI. |
| Chromium with isolated daemon | working tree | passed | The recovery checks passed with a duplicate asset request. An injected page reload failed the navigation assertion as intended. |

## Next / open issues
The CI trace did not identify which asset the browser requested twice. The checks cover entry JavaScript, preloads and styles.
