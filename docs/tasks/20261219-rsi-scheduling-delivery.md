# Complete RSI reports and low concurrency recovery
branch: feat/rsi-scheduling-delivery · status: completed · updated: 2026-12-19

## Goal
Improve complete feedback delivery and shorten recovery when long trials leave admission windows without valid completions.

## Changes
- Rank feasible jobs by measurement, estimated remaining lease work or the unfinished fraction. Read current trial counts once per decision from the existing store, including pending work and independent verification. Preserve first-lease and queue aging protections.
- Offer opt-in adaptive admission v3 with bounded recovery below the initial setting, short-lived progress evidence, limited startup tolerance and rollback on pressure. Existing policies and defaults remain available.
- Expose decision details in the contract, timeline, CLI and Web.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Focused scheduling tests | f5cc6977 + changes | passed | SQLite and synthetic execution and pressure fixtures |
| pnpm verify | f5cc6977 + changes | passed | CI Python 3.11, 2,091 tests passed and 59 skipped, both builds complete |
| Packaged CLI plan | f5cc6977 + changes | passed | Four provider plans retained their declared workload and capability check without submission |
| Live Docker and inference | f5cc6977 + changes | not_run | Offline evaluation only to isolate shared workloads |

## Next / open issues
Validate under isolated real load before promoting either option. Remaining lease work does not model future concurrency or shared service delays.
