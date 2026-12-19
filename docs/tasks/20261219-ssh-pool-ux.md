# SSH observation, placement feedback and retained solve export
branch: fix/ssh-pool-ux · status: completed · updated: 2026-12-19

## Goal

Keep SSH monitoring lightweight and placement usable while reports change. Preserve verified remote solve results in exports.

## Changes

- Reuse SSH observations, report configured and effective access separately, and allow confirmed mode changes in the server view.
- Stream card previews, preserve drag targets, check published queue protection, and reject superseded previews.
- Verify retained outputs during folder export and reject hard-linked files in portable transfers.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SSH | working tree | passed | Real repeated read-only Linux reports on two hosts. A fake SSH process covered interruption and reconnect. |
| Focused tests | working tree | passed | Real filesystem, SQLite and tar. Synthetic GPU reports, worker dispatch and browser API. |
| Browser regression | working tree | passed | 23 Chromium scenarios with synthetic API data. Includes stable drop coordinates, mode confirmation, cancellation after queue removal and mobile multi-GPU placement. |
| Final `pnpm verify` | working tree | passed | Python 3.11 CI environment. Checks, 2,058 tests and builds passed, 61 tests skipped. |

## Next / open issues

Preview is advisory. The scheduler and worker recheck admission before launch.
