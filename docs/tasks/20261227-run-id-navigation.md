# Keyboard review of long Run deletion lists
branch: fix/review-recovery · status: completed · updated: 2026-12-27

## Goal
Keep the first and last selected Run IDs reachable in a short confirmation dialog.

## Changes
- Handle Ctrl or Meta with Home and End in the read-only ID list. Leave range selection, copying, Tab and Escape to the browser.
- Check the visible last line, return to the start, unchanged dialog scroll, full selection and focus transfer.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium 158.0.8127.88 | f226b121 | failed | The same 2,001-ID fixture timed out locally and in CI. Locally Ctrl+End scrolled the outer dialog and left the list at its first row. |
| Chromium 158.0.8127.88 | working tree | passed | With synthetic data at 320 × 320, the list scrolled to the last ID and back. Focus stayed on the list and the dialog stayed in place. |

## Next / open issues
The browser checks use synthetic Runs. No stored Run is deleted.
