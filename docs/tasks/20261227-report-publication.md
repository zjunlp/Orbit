# Recover a report opened just before publication
branch: fix/review-recovery · status: completed · updated: 2026-12-27

## Goal
Show the requested revision when the first version listing arrives after an empty read.

## Changes
Retry the missing revision once when the index lists it. Keep a loaded revision and do not loop if the report is still missing.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Pinned link during execution | 72096d6d | failed | The selector listed r1 after completion while the body still reported it missing. |
| Chromium with intercepted API | working tree | passed | Both response orders recovered r1. A repeated miss stopped after one retry and selecting r3 still worked. |

## Next / open issues
Manual retry remains available after a repeated miss or a transport error.
