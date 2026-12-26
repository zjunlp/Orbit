# Follow the installer through report inspection and removal
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep the package instructions usable with v0.3.0 and source builds, and surface failures
when a user copies the guide's evaluation commands.

## Changes

- Both package READMEs distinguish the default data paths and link to the pre-launch
  disk setup and uninstall instructions. The guide covers npm, pip and uv removal while
  preserving local records and credentials.
- Stop the evaluation command chain if inspection or waiting fails. Show the current
  report with `--latest` and explain how to inspect failed trials or earlier revisions.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Installer and CLI review | v0.3.0 and 7e879065 + changes | passed | Compared local sources for configuration, waiting and report options. |
| Documentation links and Chromium | 7e879065 + changes | passed | Five documentation tests and nine local site cases. Checked search, copied commands, manual selection, enlarged text and static fallback with external requests blocked. |
| Shell and code checks | 7e879065 + changes | passed | A CLI double checked success and failures at each step. Biome, Orbit and Web type checks and diff whitespace passed. |
| Package removal and live evaluation | 7e879065 + changes | not_run | No installed software, account or real workload was touched. |

## Next / open issues

Review the version-specific storage advice when the next package is released.
