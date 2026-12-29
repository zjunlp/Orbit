# Retry a registered environment's task listing independently
branch: fix/orbit-review-regressions · status: completed · updated: 2026-12-29

## Goal
Let users retry a failed task listing while an unrelated compatibility request is still pending.

## Changes
Use the loading state of the request the button triggers for its label, disabled state and
`aria-busy`. Missing registrations still require a full refresh.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Evaluation compatibility browser test | working tree | passed | Chromium with synthetic HTTP responses. A held compatibility reply allowed a task retry and repeated clicks started one request. |
| Web browser CI | working tree | passed | All 17 scripts completed with local Chromium. |

## Next / open issues
This interaction test does not submit a real evaluation.
