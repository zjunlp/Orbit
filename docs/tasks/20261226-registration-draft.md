# Keep benchmark definition edits on the add page
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep a user's JSON edits when a file cannot be loaded or the user switches to the tutorial.

## Changes
Replace the draft only after a successful file read or an explicit tutorial handoff. Discard the previous preview so registration uses the checked draft.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | before and after | passed | Simulated HTTP at 320 and 1280 px. Kept edits through conflicting names, failed reads, oversized files, switching forms and a delayed read. Checked explicit handoff and registration. |

## Next / open issues
Drafts remain in memory only while the add page stays open.
