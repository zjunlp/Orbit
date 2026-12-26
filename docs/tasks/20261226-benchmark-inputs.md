# Handle incorrect local arguments before starting the daemon
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Report known argument errors without waiting for a producer to close stdin or starting a registration with an unintended path.

## Changes
Check explicit request IDs and folders before reading a Run or evaluation submission. Retain the conflict check with the JSON request ID. Apply the existing benchmark definition schema before connecting for inline registration. Keep empty checkout, resource and split destination strings distinct from omitted options.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Piped input | before and after | passed | Both submission commands rejected invalid IDs and folders while stdin remained open. Valid plans and embedded ID handling matched. |
| Real CPU tutorial | working tree | passed | Six invalid invocations left no daemon state. Registration, duplicate refusal, task split, submission, grade and cleanup succeeded with the intended paths. |
| Command compatibility | working tree | passed | 60 valid registration combinations matched against an explicit HTTP double. Submission and registration suites passed. |

## Next / open issues
If the input and options are both invalid, the known option error is now reported first.
