# Gateway queue attribution and single-slot recovery
branch: feat/rsi-scheduling-p2 · status: completed · updated: 2026-12-19

## Goal
Distinguish live waits from historical peaks on shared inference services and recover host capacity during long runs with few completions.

## Changes
- Opt-in admission v5 accepts scoped queue counts and durations. Missing ownership remains unknown. The controller keeps raw alerts separate from actions and preserves protection for sustained waits.
- Require feasible demand for a bounded floor probe and actual progress for confirmation. Recheck moderate short-term I/O once before halving a productive two-slot limit.
- Keep previous versions available and expose independent switches and window evidence through contracts, client, CLI and Web.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Focused tests | f5cc6977 + changes | passed | Synthetic gateway and controller cases, SQLite and simulated launches, client, CLI and Web |
| pnpm verify | f5cc6977 + changes | passed | 2,139 passed, 59 skipped. Both builds and packaged CLI version check passed. |
| Live Docker, inference and gateway attribution | f5cc6977 + changes | not_run | Offline validation only, shared workloads isolated |

## Next / open issues
Validate local counters from a trusted gateway and measure closed-loop pressure on independent workloads before changing defaults.
