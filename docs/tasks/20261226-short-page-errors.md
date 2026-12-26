# Keep reload, retry and note recovery reachable on short screens
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let readers return to their work after a page download or Run request fails.

## Changes
Allow direct empty states to scroll and wrap long identifiers. Announce page failures. Report failed script and stylesheet filenames only if the browser test fails.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Short screen | before fix | failed | At 320 by 256 the reload button extended below the viewport and scrolling could not reach it. |
| Built Web and daemon | working tree | passed | Chromium could reach Reload after an intercepted asset failure and open the same route. The isolated daemon used no experiment submissions. |
| Run requests and notes | working tree | passed | Simulated APIs covered 20 read cases, 14 note cases and 240 selected Runs. Offline and failed script or CSS checks preserved navigation and selection. |

## Next / open issues
An independent cold launch once reported ERR_NETWORK_CHANGED. Its relation to an earlier timeout is unknown. Browser assertions still fail on unexpected load errors.
