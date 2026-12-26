# Keep remote Run details readable while records sync
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep diagnostics and the link to the first error reachable on short screens.

## Changes
Allow the existing Run header and sync notice to scroll out of view. Reserve space for the active tab and keep the existing log layout.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium | before and after | passed | Synthetic HTTP and SSE. On four short screens with and without a pending sync status, the error link was reachable in zero of eight cases before and eight of eight after. Followed the link, returned, activated it by keyboard and completed sync. |
| Existing browser checks | working tree | passed | Five remote record and ten artifact checks passed with the normal UTF-8 locale. Web build and formatting passed. |

## Next / open issues
With the locale unset the artifact download name check also fails on the baseline. No remote worker was required.
