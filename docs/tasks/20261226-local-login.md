# Explain which CLI performs device login
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Help users recover when the daemon finds Codex but device login cannot run in the current terminal.

## Changes
- Distinguish an unavailable executable, a login that exits unsuccessfully and a missing login file.
  Route interactive output to stderr to keep the profile result readable as JSON.
- Clarify which environment each check uses in both guide languages. Align benchmark onboarding
  instructions with the current comparison and registration controls.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI input tests | working tree | passed | Seven tests. An explicit login double verified its arguments, private temporary home and cleanup. |
| Source and built CLI with a local daemon | working tree | passed | An offline double exercised a missing execute bit, exit 127, no login file and a synthetic successful profile. No login directory remained. The profile file had mode 0600 and stdout parsed as JSON. |
| External device authorization | working tree | not_run | No account access or network login. |

## Next / open issues
Changing the shell environment requires restarting an existing daemon after work and cleanup finish.
