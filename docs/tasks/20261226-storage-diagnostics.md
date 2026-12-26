# Distinguish state and data disks in the Web workspace
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Help users see why new work may be waiting when the data disk has plenty of space and the database disk is full.

## Changes
- Show the daemon's `orbit home` check beside data capacity in Settings. Share the report with System checks, preserve the exact diagnostic for copying and identify stale or missing readings.
- Label retained paths and free space as previous readings when the data directory is unavailable. Keep state disk health visible and offer a retry.
- Use the same filesystem block size and conservative free-space precision in the node probe and doctor. Report a failed local start check below 5 GB and offer to refresh both readings.
- Label data capacity in Resources and keep node admission messages separate from individual Run reasons.
- Wrap long Run messages and let users expand long queue reasons in the list with the keyboard or a tap.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial Chromium regressions | working tree before UI fixes | failed | Local storage omitted the failing state disk. Long queue messages were clipped on the detail and list pages at 320 px. |
| Chromium system-checks and run-reads | working tree | passed | 25 checks with explicit API and event fixtures. Covered low space, exhausted inodes, permission errors, independent data capacity, stale reports, recovery, missing checks, workspace activity and keyboard expansion. |
| `test:browser:settings-live` | working tree | passed | Real Chromium and a private daemon with built Web, also verified through isolated Vite. Checked long paths and capacity against HTTP replies at 320 and 1200 px. Temporarily moved and replaced the test data directory at the same path. Verified the 503 message, stale and first-read errors, then restored it and retried. No HTTP mocks, workloads or notifications. |
| Web tests, typecheck and focused Biome | working tree | passed | 358 tests in 56 files. |
| Data disk boundary | before fix | failed | Four filesystem fixtures reproduced a warning below the hard limit or a mismatch between fragment size and block size. |
| Probe and scheduling | working tree | passed | 49 tests. Checked the 5 GB boundary down to one block. Chromium with API fixtures showed the same 4.9 GB on both pages, the reason for waiting and recovery at 5 GB. |
| Real disk exhaustion | working tree | not_run | Used synthetic diagnostics to avoid filling or changing permissions on a filesystem. |

## Next / open issues
Older daemons may omit the home check. The UI leaves state disk health unknown in that case.
