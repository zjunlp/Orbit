# Show the required definition for manual benchmark imports
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep users from filling in a local resource that the import path ignores.

## Changes
Show the complete preparation command with --registration-file when a family requires a definition. Omit the unused reuse path in the CLI and Web, including hidden paths restored from history. Preserve guides, field aliases and optional imports.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and daemon | working tree | passed | Nine synthetic definitions with matching identities reached import previews without starting a Run. The other 55 recipe descriptions were unchanged. All 72 related tests passed. |
| Production Web in Chromium | working tree | passed | Controlled HTTP with actual recipe metadata and planning logic. All nine families kept one definition input, five mixed recipes kept their manual paths and clearing an optional definition restored reuse. Five component tests and the preparation browser check passed. |

## Next / open issues
These checks cover preparation previews. Official graders and data were not used.
