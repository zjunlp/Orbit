# Keep copy feedback attached to the selected installation command
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Help readers choose the right installer and recover from an unavailable Orbit command.

## Changes
Clear old copy feedback when context changes. Ignore delayed clipboard completions for superseded commands. Make the original Bash error searchable in both languages and list installer-specific path checks.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium public site | working tree | passed | The full bilingual suite passed with delayed clipboard rejection, manual selection, installation choices and error searches. |
| Offline walkthrough | working tree | passed | Local file pages made no external requests at 320 and 1280 pixels. Manual copying matched the selected text in 160 checks across local and simulated hosted pages. Clipboard rejection was simulated. |

## Next / open issues
Physical phone and operating system clipboard permission dialogs were not exercised.
