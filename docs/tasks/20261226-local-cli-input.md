# Parse local command inputs before starting the daemon
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Report invalid local input immediately on a fresh installation.

## Changes
Move existing Run and sweep specification building, benchmark scaffolding inputs, submission IDs, identity flags and benchmark options ahead of the first daemon connection. Reject conflicting submit flags before reading stdin. Build the client-side plan digest only when printing a plan.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Invalid input | before and after | passed | Six real CLI invocations in fresh temporary homes. Identical errors, daemon starts fell from six to zero, median time from 1.47 s to 0.47 s. |
| Benchmark submission | before and after | passed | Three malformed flags produced no daemon starts or health requests. Two valid CLI requests retained their original bodies and request counts against a local daemon with an unregistered benchmark. |
| Valid commands | before and after | passed | Created a tutorial, queried a UUID, submitted a manual Run and a two-item manual sweep. Compared specifications and cancelled the queued Runs. |
| Submission flags | before and after | passed | Twelve real CLI invocations with conflicting flags returned while the pipe remained open. Checked text and JSON error output and ten plan, help and invalid JSON cases. |
| Submission plans | before and after | passed | Matched the printed digest against a local daemon receipt. A repeat request returned the same Job. With a simulated client and 60,000 task IDs, median local processing fell from 13 to 6 ms. |

## Next / open issues
The manual commands did not run containers.
