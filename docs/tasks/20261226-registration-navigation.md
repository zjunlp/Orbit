# Protect benchmark drafts and pending registration on navigation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Prevent browser navigation from silently discarding imported definitions or hiding an in-flight registration.

## Changes
Reuse the unsaved changes guard. Keep drafts only in page memory, prevent form switching during a write and clear the draft after success. Focus the import heading on tutorial handoff. Run the onboarding browser check with its own isolated server in CI.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Synthetic Chromium | working tree | passed | Keyboard checks at 320 and 1,280 px retained the draft on cancelled navigation and showed the result of a single delayed write. Explicit discard, failure recovery and tutorial handoff passed. |
| Live registration and tutorial | working tree | passed | Built Web and temporary loopback daemons completed onboarding and registration without running the submitted benchmark. |

## Next / open issues
Leaving after explicit confirmation cannot cancel an accepted request. Check the list before submitting again.
