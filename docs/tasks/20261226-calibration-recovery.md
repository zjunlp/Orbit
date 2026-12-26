# Distinguish rejected calibration inputs from an interrupted submission
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid instructing users to retry invalid inputs while keeping recovery commands for uncertain submissions.

## Changes
Share the HTTP rejection rule with Run and Job submission. Keep the request ID and show an executable Job inspection command after an acknowledged submission. Use static catalog examples for product discovery in the onboarding guide.

Show the daemon's calibration verdict and checks in `bench show` after completion. Show only the phase or cancellation for unfinished or cancelled checks. Keep JSON and exit status unchanged. Document JSON lookup for older CLIs and direct readers to the timeline for control runs.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local daemon | working tree | passed | Rejected a missing benchmark and task, including JSON mode, without creating Runs. A fresh installation registered the draft from inspection and completed CPU evaluations. |
| Submission and recovery | working tree | passed | 138 focused tests passed. A simulated client covered 56 combinations of request and read failures, including timeouts, conflicts and server errors. |
| Catalog discovery | working tree | passed | On a synthetic catalog, three static examples returned the same table without reading the 10,000 Trials of the dynamic calls. |
| Interrupted wait | working tree | passed | 48 CLI, calibration and documentation tests. A client double reproduced valid scores that failed the empty control check. Covered cancellation, rescoring, running and older Job details. |
| Public guide | working tree | passed | Offline Chromium copied the JSON lookup and found both usage messages in English and Chinese. Web and Orbit types and Biome passed. |
| Live evaluations and publishing | CLI display follow-up | not_run | Read-only presentation change. No Agent or Docker tasks were started. |

## Next / open issues
Static browsing uses cached registration links. Open a family without the flag for current local details.
