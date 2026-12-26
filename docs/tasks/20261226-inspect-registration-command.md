# Print the registration command for a single benchmark entry
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let users register a discovered benchmark without creating an intermediate file.

## Changes
Print a shell-quoted create-only command alongside the draft. Harbor requires its interpreter path. Retain add-file for edited drafts and preserve structured inspect output.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and local daemon | working tree | passed | Registered both generated CPU templates and one synthetic Harbor task using the printed commands with special characters in paths. Each reported one of one tasks. Repeating the command preserved the registration. No evaluation was launched. |
| CLI compatibility | working tree | passed | Five JSON variants matched. All three registration requests matched the draft-file path using a client double. Types and 46 tests passed. |

## Next / open issues
This covers registration and task enumeration. Harbor grading was not run.
