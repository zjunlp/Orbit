# Check permissions through an explicitly selected data alias
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Give an owned data directory the same permission checks when selected by its path or a symlink.

## Changes
- Bind the data directory before repairing permissions. Accept an explicit link only when the link
  and target belong to the current user and the target matches the bound directory.
- Keep the external root mode unchanged. Reject replacement directories and links inside managed trees.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Saved alias | Before fix | failed | The CLI accepted the alias. Startup skipped a 0775 runs directory and warned about two absent paths. |
| Storage, paths and private state | Working tree | passed | 66 tests with temporary files. Doctor tool probes and foreign owners were simulated. Reran the CLI suite outside the sandbox after child output was unavailable. |
| Offline CLI and startup helpers | Working tree | passed | Saved an alias and alternated with its physical path. Only the first check repaired runs to 0700. |
| Orbit typecheck and focused Biome | Working tree | passed | Checked all changed TypeScript files. |
| CLI, daemon and HTTP doctor | Working tree | passed | Two starts with an external alias. The first tightened only runs from 0775 to 0700. The external root stayed 0755 with no new directories. Both private-state checks passed. Docker was intentionally offline. |

## Next / open issues
The default data directory still requires a real directory. No data is moved.
