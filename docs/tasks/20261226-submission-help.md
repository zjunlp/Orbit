# Preserve evaluation inputs while checking setup
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep the current selection when opening Agent details or credential settings. Show usable commands for policy registrations without fixed batches.

## Changes
Open both setup links in a new tab. Supply the benchmark, policy and sample-plan arguments for a regular evaluation. Scope the rescore example to one Trial after the Job finishes.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | before and after | passed | Opening setup and returning used to select all 103 tasks. After refreshing configuration twice, only the chosen task, method and model were sent with the updated profile. API responses were simulated. |
| CLI command parsing | working tree | passed | The regular submission parsed with a sample plan. The rescore command passed just one Trial ID to a simulated client. |

## Next / open issues
No persistent draft storage or real policy execution.
