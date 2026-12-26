# Remove owned read-only directories after explicit deletion
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Avoid leaving untracked Run or Job files when their owner selected deletion and a copied
directory lacks write permission.

## Changes

- Share the pinned directory walk with unpublished transfer cleanup. Temporarily add owner
  write and search permission to verified directories owned by the daemon account. Restore
  the mode through the original descriptor on return or failure if ownership and mode still
  match. Leave file modes, link targets and unrelated directories alone.
- Compare Linux mount IDs against the selected record's parent before descending. A dedicated
  data volume is valid. A mount inside the removal tree stops that walk.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Three cancelled Runs and service restart | before fix | failed | Directories with modes 0555 and 0500 left 256 KiB outside the folder totals after their records were deleted. |
| Same fixture | working tree | passed | No remaining directories or bytes. Used local SQLite with admission and dispatch disabled. |
| Cleanup, storage, archive, solve output and deletion races | working tree | passed | 87 tests. The eight new checks also passed with umask 077. Mount IDs, a different effective owner and an interrupted unlink were simulated. Retried sandbox-blocked archive tests in an isolated home. |
| Descriptor count and cost | working tree | passed | 64 deletions under a 32-descriptor limit kept the count stable. Median cleanup of 1,200 empty subdirectories over five local runs rose from 109 to 150 ms with mount checks. |
| Orbit type check and focused Biome | working tree | passed | No build required. |
| Real bind mounts and privileged Docker cleanup | working tree | not_run | Used temporary directories and unprivileged local cleanup. |

## Next / open issues

Directories the daemon cannot open cannot receive a permission adjustment. The existing
Docker fallback and paths without procfs are unchanged.
