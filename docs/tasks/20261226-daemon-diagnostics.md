# Bound unattended daemon diagnostics
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep repeated polling errors and long-running background output from taking over the state disk.

## Changes
Log up to 64 distinct HTTP errors per minute, with an omission count on the next logged error. The background daemon periodically keeps a recent tail of an oversized log after verifying the inherited descriptor. Foreground output stays untouched.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Daemon and CLI tests | working tree | passed | 104 tests covering log trimming, file identity, startup failures and HTTP reporting. |
| Local HTTP polling | working tree | passed | 120 failures against a disposable unreadable metrics file returned 500. Diagnostics fell from 149,280 to 1,244 bytes. Access restored, the next read returned 200. |
| Background CLI | working tree | passed | A disposable 32 MiB log retained about 1 MiB and accepted later diagnostics without extra log files. |

## Next / open issues
The periodic check allows temporary growth between checks. Run logs and artifacts have separate retention.
