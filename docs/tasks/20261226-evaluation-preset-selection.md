# Open the requested benchmark when restoring an evaluation draft
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep a saved task file for another benchmark from redirecting an explicit evaluation link.

## Changes
Honor the selected benchmark in the URL. Remember manual switches on refresh and leave unrelated saved drafts intact on initial render.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Web suite | working tree | passed | 414 tests |
| Local Chromium | working tree | passed | Two tutorial benchmarks, explicit links, manual selection, file removal, refresh and browser history. No Jobs submitted |

## Next / open issues
A manual switch still resets the task selection.
