# Find evaluations and setups by pasting names
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Find names and IDs copied with surrounding whitespace without losing the current page.

## Changes
Trim the search term for queries and local filtering. Keep the input as typed. Only reset the evaluation cursor when the term changes.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | working tree | passed | With 1,200 synthetic Jobs and the local API at 320 and 1,280 px, pasted names and IDs matched. Whitespace-only edits kept the selection and cursor without an extra request. |
| Web tests | working tree | passed | Evaluation list and configuration browser scenarios and Web unit suites passed. Independent checks covered delayed responses and older unfiltered results. |

## Next / open issues
Internal spaces still participate in the search.
