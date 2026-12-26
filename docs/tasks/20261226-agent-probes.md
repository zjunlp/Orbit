# Refresh host Agent versions after a CLI changes
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep Agent availability, version pins and evaluation setup consistent when a host CLI is
upgraded or removed while the daemon is running.

## Changes
- Reuse a probe while the executable and its selected PATH entry or wrapper retain their
  file identities. Discard results that arrive after replacement.
- When a requested release falls back to the default CLI, share its probe and recheck
  the release. Preserve the canonical path check for managed installations.
- Report a failed Claude Code version probe as unavailable, as for Codex. Custom CLIs
  without a version option can still report an unknown version.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local CLI and daemon | before fix | failed | An offline Codex double stayed ready after replacement and removal. A Claude Code double exiting 126 appeared ready. |
| Local CLI and daemon | working tree | passed | An isolated daemon picked up the changed version. Checks for a removed CLI and a failed version command returned exit 1. |
| Four Agent suites | working tree | passed | 41 tests. A batch of 64 concurrent lookups, including pins, ran one version probe per installation. Covered a changed PATH link, late results and custom CLIs. |
| Installed CLIs | working tree | passed | Codex and Claude Code returned versions under isolated homes. Only `--version` was invoked. |
| Static checks | working tree | passed | Orbit types, focused Biome and dependency boundaries. |
| Agent sessions and Docker | working tree | not_run | Version discovery only. No credentials, model calls or task execution. |

## Next / open issues
The daemon inherits its environment at startup. Changes to a shell's PATH or overrides
require restarting the daemon in the intended environment.
