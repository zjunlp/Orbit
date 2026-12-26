# Open the credential command for the selected Agent in place
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Show the relevant setup command immediately for an Agent with no profiles.

## Changes
Expand the selected card and focus its existing copy button. Keep search, filters and the general settings entry. The action only displays the command.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with simulated API | before and after | passed | Aider, Claude Code and Codex reached their own commands with zero extra requests, down from four. Checked 18 viewport widths from 320 to 1440 px. |
| Agent browser suite | working tree | passed | Nine scenarios exercised the card actions, search, keyboard and profile command. Production build, type check and formatting passed. |

## Next / open issues
The fixture does not create credentials or authenticate an account.
