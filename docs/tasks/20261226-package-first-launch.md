# Open the local workspace directly from package instructions
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let npm and Python users reach the Web UI without running unrelated diagnostics first.

## Changes
Present the Web command first, explain storage options before launch and keep doctor for troubleshooting. Make agent guidance follow the selected integration and its import requirements.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Offline installation | working tree | passed | A local npm package via npx, an installed Python wheel and uvx with offline wheels opened Evaluations from fresh homes. Used real local daemons and a headless Chromium launcher in place of the desktop opener. |
| Related checks | working tree | passed | 39 documentation, plugin, inspection and tutorial tests passed. |

## Next / open issues
No public package was published. The desktop opener and remote forwarding were not exercised in these checks.
