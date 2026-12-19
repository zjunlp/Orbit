# Local benchmark reservations
branch: feat/bench-reservations · status: completed · updated: 2026-12-19

## Goal
Allow a dedicated daemon to reserve less CPU and memory for local benchmark work without lowering its execution limits.

## Changes
- Apply both caps at local placement, static shares, queue protection and feedback selection. Sum allocated roles when persisting a lease.
- Keep the original spec for execution, permanent feasibility checks and remote placement. Preserve service budgets and host pressure checks.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Allocation and reservation tests | branch | passed | 25 synthetic checks covering capacity, pressure, scope and unchanged limits |
| pnpm check | branch | passed | Types, lint, syntax and boundaries |

## Next / open issues
Reservation caps are explicit. This change does not predict resource use or prevent contention between simultaneous peaks.
