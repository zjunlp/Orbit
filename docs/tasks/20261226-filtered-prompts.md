# Navigate only visible prompts in filtered sessions
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Move to the next or previous Orbit prompt without stepping through hidden messages.

## Changes
Use the same filtered prompts for the sidebar and shortcuts. Record the owning turn during the existing pass over the transcript. Resolve highlighting and visibility from those references.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium with synthetic transcripts | before and after | passed | In 50 turns, moving between matches took one keypress instead of 15. With 2,200 turns of three messages and a match every 100 turns, median keypress to sidebar selection fell from 106 to 7 ms over ten warm measurements. |
| Turn assignment | working tree | passed | Independent comparisons matched 1,024 synthetic transcripts including mixed tools and messages before the first prompt. Two existing session tests passed. |

## Next / open issues
The owning turn costs one reference per message. The measurements exclude loading and parsing the transcript.
