# Refresh the visible session and link current Run IDs
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make it possible to recover from a failed session read and open the Runs mentioned in the transcript.

## Changes
Send Refresh to the visible panel. Pause polling the hidden trajectory. Match complete identifiers against loaded Runs so current and legacy references both work.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with simulated responses | working tree | passed | After a failed session read, Refresh fetched new messages and the hidden trajectory was not polled. Checked switching panels, late responses, keyboard access and mobile layout. |
| Run links | working tree | passed | Current IDs linked in all four locations, up from zero. Two legacy links remained valid. Unknown and embedded strings did not link. No new requests were made to resolve links. |
| Focused checks | working tree | passed | 17 component tests, two session cases and six browser export scenarios passed. |

## Next / open issues
Links depend on the Runs available to the page. No external transcripts were accessed.
