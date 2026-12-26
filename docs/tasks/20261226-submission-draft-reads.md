# Reuse the saved request during submission and retry
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce repeated work before sending a large evaluation.

## Changes
Pass the newly saved draft or the one just restored for retry to the sender. Leave the acknowledged Job and in-flight checks in place. Use the existing configuration blocker for profile ownership and its fallback text for an empty blocked reason.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic HTTP | before and after | passed | A 30,000-task request took one large JSON parse before first submission and three on retry, down from three and five. The payload and request ID matched. |
| Focused Web checks | working tree | passed | Task file and catalog recovery browser suites, compatibility, unit tests, types and build. No real evaluation was submitted. |

## Next / open issues
Session storage restrictions still limit recovery after closing the page.
