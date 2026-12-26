# Load profiles once per nonempty export page
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid reopening the profile registry for each sample while writing a page.

## Changes
Read current profiles on the first row of each page. Keep empty-page cancellation checks and obtain fresh values on later pages.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local CLI and read-only HTTP | before and after | passed | For 3,000 synthetic score rows, profile reads fell from 3,002 to five. Output bytes were identical. End-to-end timing varied across runs. |
| Evidence checks | working tree | passed | 57 tests, plus empty-page cancellation and profile replacement between pages. |

## Next / open issues
The manifest still uses separate reads.
