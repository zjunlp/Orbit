# Disable refresh controls before the next read starts
branch: fix/review-recovery · status: completed · updated: 2026-12-27

## Goal
A quick second activation of Retry evaluations must not abort the first read and start another.

## Changes
- Set the shared loading flag in the same update as the reload counter. Keep abort and stale-response handling for intentional reloads.
- Check the button when the browser starts the request and again while the response is held.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic API | c987cf44 | failed | The button was enabled at fetch. A second activation started another read and aborted the first. |
| Chromium with synthetic API | working tree | passed | Across 20 retries and 10 extra activations the browser made 20 fetch calls, down from 30. A held response retained the existing results. |

## Next / open issues
This check counts browser reads. It does not submit evaluations.
