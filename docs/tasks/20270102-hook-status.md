# Recover interrupted Docker command status reads
branch: fix/durable-hook-status · status: completed · updated: 2027-01-02

## Goal
Prevent an interrupted first Docker status read from skipping a hook and waiting out its entire deadline.

## Changes
Recognize a timeout signal even if the CLI exits zero. Validate status replies, retry interrupted reads within the original budget, and record their duration and outcome without command output. Only a confirmed absent command can start. Keep the existing claim and receipt for hooks, after and render.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and phase regressions | c1a72a49 with new tests | failed | A real shell handled TERM and exited zero. Docker doubles exposed skipped dispatch and malformed status acceptance. |
| Delayed first read, CPU Docker | c1a72a49 with new test | failed | A 12 s delay on the first read exhausted the 20 s hook deadline. The unreturned fixture directory was recovered and cleaned up. |
| Focused regressions | working tree | passed | 99 checks across five suites, including a real shell trapping TERM and simulated Docker responses. |
| Real ending phases | working tree | passed | Eight isolated Docker checks. A delayed initial probe timed out, the ownership hook ran once, and cleanup released the lease. |
| Concurrent CPU Docker smoke test | working tree | passed | Six isolated runs with file writes completed ownership recovery and cleanup without an injected delay. |
| pnpm verify, initial attempts | working tree | failed | Sandbox denied subprocesses. System Python 3.10 lacked asyncio.timeout. |
| pnpm verify, Python 3.11 | working tree | passed | 3,488 tests passed, 76 skipped. Build and static checks passed. |
| Production benchmark load | working tree | not_run | The controlled Docker checks do not measure failure frequency at production load. |

## Next / open issues
Check the new status read events on busy hosts to distinguish interrupted probes from slow commands.
