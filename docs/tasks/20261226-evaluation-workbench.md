# Reliable evaluation review and task reuse
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep large task selections intact through navigation and make evidence reads and rescore attempts recoverable.

## Changes
- Keep existing short task links. Long selections use a URL fragment with a source and count check. Block incomplete selections and preserve the return link during submission recovery.
- Distinguish missing Runs from pending and failed reads across trial tabs. Support retrying the output listing. Fetch the report list once for a completed Job and only the requested revision for a pinned Trial.
- Lock conflicting actions during rescoring, honor active sibling Trials, refresh after uncertain responses and show skipped Trial IDs and reasons.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial Chromium regressions | before fixes | failed | Reloading a 300-task selection returned HTTP 431. A pending rescore allowed a second request. A delayed Run appeared absent. |
| Web typecheck, focused Biome and Vitest | working tree | passed | 75 tests across task selection, submission recovery, routes and report inspection. |
| Chromium with isolated Vite and simulated HTTP | working tree | passed | `report-workspace`, `trajectory-export` and `task-files` covered history, reload, missing fragments, pinned evidence, failed reads, retry, partial rescore results and narrow screens. |
| Live calibration and report selection | working tree | passed | The CPU tutorial produced two revisions. Chromium downloaded both and checked them against the CLI. |
| Manual rescore from Web | working tree | not_run | The live calibration rescored automatically. Browser tests for the manual action used explicit fixtures. |

## Next / open issues
Older daemons can return the full history for the [new version selector](20261226-report-versions.md). Very large links remain subject to browser URL limits.
