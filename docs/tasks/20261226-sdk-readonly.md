# Document SDK installation with a read-only v0.3.0 CLI
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Unblock the published SDK when pip cannot create its build directory alongside the CLI.

## Changes
Link the homepage and the English and Chinese setup guides to a temporary-copy install. Keep the installed package unchanged and propagate pip's exit status. Allow the animation controls to shrink on narrow, enlarged screens.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Read-only published source | working tree | passed | The original command failed in a read-only directory. An offline install from the temporary copy succeeded, the client imported, and a forced dependency error returned nonzero. Neither case changed the source or retained the copy. |
| Chromium | working tree | passed | Twelve public site checks and ten localized viewport and text-size cases passed. The animation toggle stayed on screen at 320 px with 225% text. |

## Next / open issues
The workaround applies to the released setuptools package. The current source uses Hatchling.
