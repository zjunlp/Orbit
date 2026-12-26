# Show copyable commands when inspecting Runs and recovering waits
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Preserve the original arguments of a displayed command and give users a way out of a failed lookup.

## Changes
Reuse the existing shell quoting function for the Run command. On an HTTP 404 while waiting, point to the saved Job list. Other failures still show the resume command. Keep JSON unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Fresh Git project and Docker | working tree | passed | Ran the documented Python example on CPU. The log contained the expected greeting. Parsed the displayed command back to the original JSON argument array and verified successful cleanup. |
| CLI with simulated API | working tree | passed | The shell recovered all 16 argument vectors across show and resume, up from two. Independent comparisons covered 30 cases and 18 focused tests passed. |
| Local daemon and wait | working tree | passed | A missing Job produced the list command with unchanged JSON. 75 tests and 16 independent simulated cases passed, including a missing retained Run and an interrupted read. |

## Next / open issues
The CLI does not resubmit the evaluation or make an extra lookup.
