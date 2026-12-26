# Preserve the selected execution route from benchmark comparison
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Open the same preparation form from the benchmark card, detail and comparison views.

## Changes
Reuse the preparation link builder with the current execution filter in the comparison table. Preserve the default route for ambiguous or unfiltered families.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium and synthetic API | before and after | passed | The comparison action dropped the Native filter for LIBERO. It now carries the same integration as the card. |
| Browser regression | working tree | passed | The existing benchmark comparison suite passed. |

## Next / open issues
No dataset was downloaded or registered for this check.
