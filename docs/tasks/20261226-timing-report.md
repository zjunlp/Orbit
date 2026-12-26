# Refresh Job timing when a report revision arrives
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Show newly released leases and rescoring Runs while a user stays on Timing.

## Changes
Use the report generation already observed by the Job page to refresh its timeline. Keep the existing polling interval for active work.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic Jobs | working tree | passed | Displayed one of two released Runs during cleanup, then two of two at publication and three of three after rescoring. No periodic timeline reads for idle Jobs. |
| Report workspace and component tests | working tree | passed | Chromium with intercepted responses covered revisions and narrow layouts. Seven focused tests, Web types and build passed. |

## Next / open issues
This check covers the Web lifecycle with controlled responses.
