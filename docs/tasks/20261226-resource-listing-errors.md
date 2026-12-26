# Surface resource file errors in task and coverage text
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Explain why a supported task can still be blocked from submission.

## Changes
Show the resource error already returned by the daemon on standard error for text output. Keep task counts, JSON and exit status unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local daemon and CLI | working tree | passed | Registered the adapter and manifest templates in paths containing spaces and Chinese characters. Invalid JSON produced a warning for both commands. Restoring the file cleared the warning. No Run was created. |
| Command comparisons | working tree | passed | 40 tests passed. Compared 32 command combinations using real template adapters with an isolated connection substitute. An independent 24 cases verified output and one request per command. |

## Next / open issues
Coverage describes task support. A workflow can still have missing resources.
