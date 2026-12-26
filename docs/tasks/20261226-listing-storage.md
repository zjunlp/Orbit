# Keep manifest listings on the selected data disk
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid a shared temporary directory across separate installations and leave no cache
directory after a failed listing or a manifest with inline tasks.

## Changes
- Pass the daemon's data path and binding only to the built-in manifest adapter. Check
  the root, private cache directories and regular file before reuse and publication.
- Create `cache/manifest-tasks/` on the first successful command listing with a known
  image. Include it in the directory inventory, permission checks and download exclusions.
- Keep a disposable listing or linked cache parent from changing the startup layout.
  Allow other keys to create private parent directories. Publish new keys exclusively.
- Standalone adapter calls without a binding run without persistent caching.
  Leave previous temporary directories and submitted Job data alone.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Disk separation | before fix | failed | Four tests reproduced reuse outside the selected disk, including a disk exchanged during listing. |
| Cold start and layout | before follow-up | failed | Six cases covered concurrent misses, shared directories and layout detection through a linked cache parent. |
| Adapter and storage suites | working tree | passed | 173 tests in eight files. Includes the external adapter environment, linked cache parents, concurrent misses, retries, paths and permissions. The focused cache tests used a Docker double. |
| Two local daemons | working tree | passed | Separate data paths and a shared temporary directory. Three offline CPU Docker listings covered initial population and one repair. Restart and an unavailable Docker CLI reused the pinned listing. No Jobs or Runs. |

## Next / open issues
Mutable tags still require a local image inspection. A failed publish can leave an
empty cache directory. The next lookup can retry.
