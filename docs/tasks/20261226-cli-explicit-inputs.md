# Preserve explicit paths and Agent version choices
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep empty shell variables from switching an import to a download, selecting the current directory as a bundle or silently running a different release.

## Changes
Resolve supplied download, import and reuse paths as CLI options. Keep an omitted path distinct from an empty one. Share Agent selector parsing across method specifications and release management.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI with a fresh home | working tree | passed | Eight invalid commands identified the option or version problem locally without creating state or data directories. |
| Simulated clients | working tree | passed | Checked 48 path variations and 24 release selections. Explicit current directory, spaces, home expansion, prerelease versions and unpinned methods still work. |

## Next / open issues
Other method fields can contain an at sign. Only the Agent selector uses it to separate the version.
