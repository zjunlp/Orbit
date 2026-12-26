# Verify installation paths before switching packages or backing up
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Help users identify the active CLI, keep their history when switching installers and
avoid a backup containing only symbolic links.

## Changes

- Both READMEs show how to check the launcher and paths before startup.
- The [storage guide](../guides/local-data.md) covers version differences, disk selection,
  flat layout detection, uninstall behavior and physical backup locations.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Offline CLI comparison | v0.3.0 tag and working tree | passed | The same version string produced different defaults. The tag needed an existing home to save the setting. The local npm archive and wheel selected the new layout. The wheel used a host Node fixture. |
| Temporary home and data links | working tree | passed | Archiving just the aliases preserved two links without the database directory or Run files. The guide resolved both targets, including paths with spaces. |
| Guide examples and navigation | working tree | passed | Four Bash blocks parsed. Tested fresh, flat, missing and linked paths, environment overrides, invalid input and the physical path fallback. Six documentation tests passed. |
| Global installs, removal and live workloads | working tree | not_run | Used local artifacts and disposable fixtures. |

## Next / open issues

Recheck the version-specific setup advice at the next release.
