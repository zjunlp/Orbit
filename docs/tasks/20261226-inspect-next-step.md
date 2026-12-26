# Show the next command after benchmark inspection
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Help users turn a local benchmark directory into a usable registration.

## Changes
Tailor the text to the detected layout. Show the draft and a create-only registration command for reviewed sources. Keep the checklist in JSON and describe when to preview coverage.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI output | working tree | passed | The original JSON matched across five layouts. Eleven focused tests passed. Independent checks also covered symlinks and incomplete inspection. |
| Local installation workflow | working tree | passed | Generated both CPU templates, saved their inspection drafts, registered each with the suggested command and checked coverage with a real local daemon. Inspection itself started no daemon. |

## Next / open issues
Inspection does not run upstream code. Registration executes the adapter.
