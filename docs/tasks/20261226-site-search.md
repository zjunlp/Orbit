# Keep the catalog search field in view
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Make the `/` shortcut in the [benchmark catalog](../index.html#integrations) usable with
large text and on short screens.

## Changes

Show the catalog heading when it fits above the focused search field. Otherwise scroll
to the search controls. Keep the page's motion preference and existing keyboard behavior.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Offline Chromium | 7e879065 + changes | passed | At 320 × 568 with 200% text, the English input moved from y=901–955 to 135–189. At 568 × 320 with standard text it moved from y=306–333 to 93–120. Tested both languages and motion settings. |
| Public site tests | 7e879065 + changes | passed | The new visibility assertion failed before the fix. The shortcut now brings the entire field into view and Enter focuses the first matching benchmark. |
| Other browsers and live deployment | 7e879065 + changes | not_run | Temporary local site with intercepted requests. |

## Next / open issues

Keep the keyboard test with the mobile navigation checks.
