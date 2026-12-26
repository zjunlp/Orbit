# Private staging and safe removal of Agent releases
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid retaining npm downloads in each install Run. Protect existing and in-use versions during retries and removal.

## Changes
- Reserve a private temporary directory beside the requested release. Give npm separate installation and cache paths inside it. Keep package scripts disabled.
- Check the executable before publishing by rename, then check the installed version again after removing the cache. Concurrent attempts reuse the verified release.
- On failure or normal cancellation, wait for npm to exit before removing the owned temporary directory. Roll back a failed final probe only when this attempt published the same directory. Leave existing versions and legacy `.partial` paths alone.
- Check the owned release directories and matching regular manifest for listing, reuse and uninstall. Resolve npm links within the release. Invalidate cached probes when the installed release or executable changes.
- Check queued, starting and running Runs and retained leases before installing or uninstalling. Recheck directory identity immediately before removal.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Path collision | before fix | failed | Staging for `1.2.3-rc.1` used the same path as a valid release named `1.2.3-rc.1.partial`. |
| Linked Agent directory | before fix | failed | Uninstall followed a linked parent and removed a sibling fixture outside the release tree. |
| Four Agent suites | working tree | passed | 39 checks with an offline npm double and a local native program as the version probe. Covered retry, concurrency, SIGTERM, internal and external links, directory replacement, lease cleanup and probe invalidation. |
| In-memory SQLite | working tree | passed | A pinned Run still blocked uninstall behind 100,001 newer completed Runs. The query plan used the Run and lease state indexes and the Run primary key. |
| Focused Biome, Orbit typecheck and module boundaries | working tree | passed | No new dependencies or changes to installation records. |
| Local npm registry | working tree | passed | Used real npm with a synthetic package served over loopback to the install worker. Verified disabled scripts, post-rename discovery, repeat install, rollback on a wrong version and no retained npm cache. |
| Host CLI probes | working tree | passed | Parsed the first version line of Codex and Claude Code with isolated homes. |
| Public registry installs and model sessions | working tree | not_run | No external packages or accounts used. |

## Next / open issues
Power loss or SIGKILL can leave an unfinished workspace. Future attempts use new private directories and do not sweep unknown content.
