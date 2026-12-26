# Keep evidence links on the correct trial while rescoring
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid displaying unrelated solve output while a verifier is replacing an adapter review.

## Changes
When the last judgment had a review and the next is pending, display verification progress. Keep the requested file in the URL and preserve the original view for legacy reports.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | before and after | passed | Local CPU tutorial outputs and synthetic HTTP state transitions. Six unrelated file requests across four cases fell to zero. Manual and automatic rescoring returned to the selected evidence. |
| Web checks | working tree | passed | 414 unit tests and three browser suites. |

## Next / open issues
The rescore transition used simulated responses, without a container.
