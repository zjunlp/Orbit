# Keep the synthetic conversation visible across reconnects
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid removing the open trial during a synthetic stream reconnect.

## Changes
Build the Run list from the same trials as the detail responses. Omit the deliberately delayed Run while testing cancellation.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | working tree | passed | Forced reconnect reproduced the focus loss with an empty list. The full conversation suite then passed twice with the original assertions. |

## Next / open issues
The change is confined to the browser fixture.
