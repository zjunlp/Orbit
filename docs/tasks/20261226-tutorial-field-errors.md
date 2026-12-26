# Show invalid tutorial options by field
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Explain invalid names and templates before connecting to the daemon.

## Changes
Display the issues from a single tutorial request parse. Clarify the existing profile name length and initial character rules.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and local daemon | working tree | passed | Bad names, bad template and both errors together produced one line per field, with no state directory. Both valid templates created tutorial files. |
| CLI output comparison | working tree | passed | 72 generated cases with a client double, covering name and path lengths, templates and JSON. Accepted requests and success output matched. |

## Next / open issues
Only the error message changed for other commands that use the profile name schema.
