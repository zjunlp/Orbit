# Refresh evaluation choices without clearing an unfinished setup
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make evaluations created in another window available to an open setup form.

## Changes
Add a refresh action beside the evaluation selector. Start from the latest page using the existing request hook. Keep copied methods and other fields. Navigation and configuration checks still reuse loaded pages.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local HTTP with synthetic SQLite history | working tree | passed | 603 evaluations at mobile and desktop widths. Revisiting the form added no requests. Refresh made one first-page read and kept the copied draft. Older pages could be loaded again. |
| Chromium with controlled responses | working tree | passed | Verified a late older page, a failed refresh and retry, an empty list, later additions, policy setup and unchanged task and folder selections at five widths. |

## Next / open issues
The explicit refresh starts a new list at the newest page. Earlier pages are available through Load older evaluations.
