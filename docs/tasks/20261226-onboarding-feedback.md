# Show tutorial and import errors beside the operation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make a failure visible when submitting a tutorial directory or importing a definition on a small screen.

## Changes
Show the directory error inside the editable group and clear it on change. Scroll only as far as needed to reveal the group or import warning.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local daemon and Chromium | before and after | passed | The message was fully visible in 20 of 20 cases across five sizes, up from three. Corrected input registered the CPU tutorial and opened its evaluation form. |
| Web checks | working tree | passed | 414 unit tests, three browser suites, type checking and build. |

## Next / open issues
Very short windows can require scrolling back to the file picker.
