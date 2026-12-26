# Read new Run events and keep lifecycle steps visible
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid transferring the full event log on every refresh and burying the Run definition below raw telemetry.

## Changes
Share the existing event cursor between requests within each mounted tab. Keep raw samples and notes in Events, with resource totals and lifecycle steps in Overview. Wrap long step messages on small screens.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium and SQLite | before and after | passed | With an hour of synthetic samples, four follow-up reads in Overview transferred 283 bytes instead of 475491. Original events remained in order after retries and terminal updates. |
| Lifecycle layout | working tree | passed | With 180 samples the Run definition began at 622 instead of 25844 pixels on desktop. Long scheduling messages fit at 320 and 390 pixels. |
| Web checks | working tree | passed | 39 tests, type and production builds, read and note browser tests. Independent review compared 330 reads including 66 simulated failures. |

## Next / open issues
Each newly opened tab still fetches the complete history once.
