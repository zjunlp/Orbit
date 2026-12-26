# Reuse the artifact listing during unrelated Run updates
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid formatting every file again on elapsed time ticks and unrelated Run events.

## Changes
Memoize the artifact tab. Run, listing, error, route and local selection changes still update the view.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium and local file listing | before and after | passed | 2,000 real files with simulated HTTP and 40 unrelated events. Median scripting time across three runs fell from 957 to 110 ms. |
| Artifact browsing | working tree | passed | 10 browser checks and 414 Web tests. Verified selection, file updates, completion and unchanged request counts. |

## Next / open issues
While active, relative modification times refresh with the existing five-second listing poll or other relevant changes.
