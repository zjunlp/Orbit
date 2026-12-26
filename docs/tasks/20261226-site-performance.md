# Defer guide artwork and hold the focused satellite control steady
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid downloading the Quickstart illustration for a different [guide chapter](../guide/index.html#install).
Let keyboard users inspect and set the [homepage](../index.html) satellite angle.

## Changes
- With scripting enabled, defer the guide illustration until the reader's chapter is selected.
  Opening Quickstart loads the original asset. The static guide still shows it with scripting off.
- Hold the angle and its accessible value during focus. Resume on blur after an unedited
  visit. Keep a manual position paused across motion preference changes until the user plays it.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| New browser assertions | before changes | failed | Installation links fetched the illustration. The focused slider advanced from 319° to 322° in 250 ms. |
| Offline Chromium | working tree | passed | At 390 and 1280 px, direct links to installation, reports and workspace skipped a 364,694-byte image. Opening Quickstart fetched it. Delayed scripts, static navigation and both languages passed. |
| Keyboard and motion | working tree | passed | At 390 and 1280 px the focused value changed zero times in 780 ms, down from twelve. A selected 1° survived both motion preferences. The orbit stopped below the fold and while minimized, then resumed on return. |
| Web types, focused Biome and documentation links | working tree | passed | Six documentation tests. |
| Live site, physical devices and screen readers | working tree | not_run | Local Chromium with intercepted requests only. |

## Next / open issues
If scripting is enabled but the guide script is blocked, the static text and links remain
available without the decorative illustration.
