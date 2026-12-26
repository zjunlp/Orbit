# Restore the comparison row on browser Back and Forward
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Return to the correct comparison row after switching a pair or paging through tasks.

## Changes
Identify saved offsets by history position and query. Restore vertically after a history traversal, keeping the search field still when editing a filter. Pass the same history key to the existing horizontal scroll helper.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium | working tree | passed | Real local HTTP and synthetic SQLite data with 124 tasks and 12 methods. Nine cases across three widths covered switching objects, paging and matching URLs in distinct history entries. Both axes restored. |
| Navigation and search | working tree | passed | Checked repeated paste, back followed by manual selection, existing comparison navigation, report browser tests and both Web unit suites. |

## Next / open issues
Setup history continues to use a stable scope while its filters replace the current URL.
