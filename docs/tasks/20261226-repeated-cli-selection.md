# Collect repeated CLI options and filter exported jobs in linear time
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep large task, trial and job selections responsive without changing their order.

## Changes
Reuse the CLI collector and keep each parse separate from the empty default. Index requested jobs and retain the original list for missing ID diagnostics.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI checks | working tree | passed | 125 checks and types. Repeated parses preserved selection and resume behavior. |
| Synthetic config and client double | before and after | passed | Six selections matched for an export of 1,001 jobs. Parsing the configuration still dominated total time. |

## Next / open issues
No live rescore was submitted for the argument benchmarks.
