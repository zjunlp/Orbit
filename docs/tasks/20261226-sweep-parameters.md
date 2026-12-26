# Preserve all sweep parameters
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Run each requested parameter combination without replacing earlier values or failing midway on long generated names.

## Changes
Append repeated parameter values in declaration order before expanding the grid. For --check, parse all parameters but build only the first combination sent to preflight. Fit the display name to the existing limit while keeping the full command, parameter values and group. Offer a copyable CPU sweep from the empty comparison page. When waiting on a manually queued Run, point to Resources and print its placement command on stderr.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Manual queue | working tree | passed | Checked repeated and interleaved keys, explicit duplicates, long Unicode values and group boundaries. The two seed lists 1,2 and 3,4 now queue 1,2,3,4 in order. Cancelled all test Runs. |
| Sweep preview | before and after | passed | Real CLI, simulated HTTP responses. A 256 by 256 sweep sent the same single check. Median peak RSS dropped from 196 to 122 MiB. Normal and smoke submissions kept every combination. |
| Example | installed CLI | passed | Executed the exact example against a local CPU Docker daemon. All three Runs succeeded and finished cleanup. |
| Waiting | working tree | passed | Simulated service replies for automatic, manually held and already finished Runs. The initial Run read supplies the hint, without another request or a change to stdout. |
| Clipboard | working tree | passed | Real Chromium with an empty simulated Run list at 320, 390, 768 and 1,280 pixels. Copied text matched the executed example. |

## Next / open issues
The CPU example needs the python:3.12-slim image.
