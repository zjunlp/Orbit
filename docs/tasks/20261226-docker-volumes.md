# Check service volume ownership and reclaim anonymous Docker volumes
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep data on other volumes intact and avoid accumulating anonymous volumes across Runs.

## Changes
Verify a named service volume's labels before mounting. Filter cleanup by the preparation attempt and skip volume queries when none were requested. Request anonymous volume cleanup with container removal. Clear inherited ownership labels and guard both possible owners of older containers before reconciliation.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Docker doubles | working tree | passed | A mismatched volume, unreadable inspection and plugin errors initially exposed false success. Regressions now reject mismatches before startup and retry cleanup on infrastructure failure. |
| Real Docker volumes | working tree | passed | An image-declared volume disappeared with an idle container. A named mount and a host file remained. An existing name failed validation for a different home and attempt. The service finalization test passed. |
| Local permission tests | working tree | passed | CPU output and metrics, quoted paths, absent paths and symlink preservation passed with a cached image. |

## Next / open issues
Old anonymous volumes already detached from a container lack reliable ownership information. Orbit does not sweep them.
