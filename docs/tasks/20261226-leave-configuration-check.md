# Allow navigation back during a configuration check
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let a user return to editing while an optional configuration check is pending.

## Changes
Use the existing invalidation handler when changing steps. Allow earlier steps and Back during checks while keeping submission exclusive.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Web in Chromium | working tree | passed | Synthetic HTTP at widths 320, 390 and 1,280. Back, earlier steps and keyboard navigation preserved the draft. A stale response could not replace a newer result. Repeated Enter submitted once. |
| Evaluation workspace | working tree | passed | Existing browser compatibility check, 57 related tests, Web types and build passed. |

## Next / open issues
Leaving the step clears an earlier successful check as before.
