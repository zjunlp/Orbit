# Keep the reader's place when public site scripts arrive late
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Let readers continue the [tutorial](../index.html#start) or the
[upgrade steps](../guide/index.html#install-upgrade) while deferred scripts load.

## Changes

Keep the visible tutorial step in place when the homepage switches to interactive controls.
In the guide, open the chapter being read and update its fragment without adding a history entry.
Direct links still open their original target when the reader has not scrolled.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Delayed scripts before the fix | 7e879065 + prior changes | failed | At 320 px the upgrade section disappeared once the script loaded. At 390 px the calibration command moved from y=367 to y=1438. |
| Public site in Chromium | working tree | passed | Delayed scripts at 320 px, both languages, installer selection, Back and Forward, direct links and static fallback. Requests were intercepted. |
| Local static server | working tree | passed | At 320, 390 and 1280 px the measured heading and commands stayed within 1 px during a scroll. A delayed image did not reset subsequent scrolling. |
| Static checks | working tree | passed | Six documentation checks, Web types and Biome. |
| Live deployment and other engines | working tree | not_run | Local Chromium only. |

## Next / open issues

Keep the delayed-script checks alongside the disabled-script cases.
