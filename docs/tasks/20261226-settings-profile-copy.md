# Copy one authentication command at a time
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid pasting multiple setup commands when the user only wants one profile.

## Changes
Give each login method a separate copy button. The API key example uses the existing hidden terminal prompt.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with simulated requests | working tree | passed | Each copy action returned one command at four viewport widths. Copying triggered no requests. The notification command remained unchanged. |
| Local terminal fixture | working tree | passed | The Codex API key command accepted a synthetic value on Enter without echo. Relay setup used simulated environment values and a test client. The login command was parsed only. |

## Next / open issues
No account was contacted or authenticated.
