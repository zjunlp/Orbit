# Actionable setup prompts
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep ordinary Runs quiet after storage setup and make the Agents page's copied profile command usable.

## Changes
- Only mention system disk use at preflight for a default data root without a Runs directory. Keep space, inode and access diagnostics and explicit storage reports.
- Use hidden standard input for credentials other than Codex device login. Show a replaceable base URL for a relay.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Private daemon and CLI | before and after | passed | On a healthy system disk, repeated Runs and daemon restart no longer triggered setup advice. Checked default, configured and environment paths. Doctor retained its diagnostic. |
| Profile commands | working tree | passed | All 11 non-Codex built-ins accepted inert placeholder input and retained the profile after restart. Checked relay syntax with a test double. |

## Next / open issues
Repeated previews before creation can still show the initial hint. No external login or model call.
