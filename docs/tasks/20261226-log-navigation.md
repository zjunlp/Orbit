# Keep log matches and error jumps visible
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Show the target of an error jump even when the current search excludes it.

## Changes
Search the lines visible under the system-message filter. Leave matches-only mode if it hides the selected error, keeping the search text.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | before and after | passed | On a five-line fixture, a jump previously changed the line link without displaying its target. Verified visible highlighting by click and key on short and 1,300-line simulated logs. Hiding and showing system lines changed search counts without fetching the log again. |

## Next / open issues
No changes to the stream or its storage.
