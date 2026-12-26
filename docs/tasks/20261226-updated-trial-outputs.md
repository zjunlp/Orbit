# Refresh the selected Trial output when its contents change
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep a running Trial's report and grader output in sync with its final status when a file is rewritten in place.

## Changes
Use byte count and modification time from the existing artifact listing to refresh report text and grading JSON. Keep rendered content in place during same-file refreshes. Replace stale grading results with the existing retry control if refreshing fails.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | working tree | passed | Synthetic HTTP and event data exercised equal-size rewrites, length changes, old responses, report revision changes and retry. Unchanged files were read once. A successful refresh kept the current scroll position. |

## Next / open issues
A change that preserves both the size and the reported modification time cannot be detected from this listing.
