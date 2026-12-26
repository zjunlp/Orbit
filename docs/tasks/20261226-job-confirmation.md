# Count shared Runs once in the Job removal prompt
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Show the number of distinct referenced Runs and avoid fetching all Trials to prepare an unused prompt.

## Changes
Count unique Run IDs across Trials, historical scores and earlier attempts. Skip the detail read only when the user has explicitly confirmed with the existing yes option. The daemon still validates the operation and returns the actual count.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Terminal and piped input with a client double | before and after | passed | Two Trials with ten references counted eight unique Runs. Tested matching and incorrect input, missing terminal, JSON output and simulated rejection. |
| Independent CLI review | working tree | passed | 48 cases per implementation, including shared solves and earlier verifiers. No real deletion was issued. |

## Next / open issues
The prompt describes references. Missing records can affect the final count.
