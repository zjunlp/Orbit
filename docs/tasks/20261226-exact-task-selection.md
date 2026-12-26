# Select one task by its full ID in the evaluation form
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make it easy to run one task when hundreds of titles or identifiers share the same text.

## Changes
Offer Only this ID beside the search field for an exact case-sensitive supported ID. Replace the manual selection in one action. Keep substring search, Add matches, frozen sets and file imports unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Registered tutorial fixture | working tree | passed | With 300 synthetic tasks, a single ID also matched 111 other rows. The API check received just the selected task. Checked partial IDs, titles, unsupported tasks, case and locked selections. |
| Chromium and keyboard | working tree | passed | 13 viewport sizes, 78 hit tests and stable search field bounds. At 170 px field width, checked keyboard access and spacing at four font scales up to 200%. |

## Next / open issues
Typing alone never changes the selection.
