# Online LPT and adapted CAAS for the local queue
branch: feat/online-lpt-caas · status: completed · updated: 2026-12-17

## Goal
Compare online duration and measured progress independently of successor estimates, including on cold starts.

## Changes
- Add cross-batch longest-first and arrival-banded, depth-first ordering to the existing admission path. Record the CAAS comparison key, timing scales and depth opportunity.
- Keep chain and batch identifiers, optional measured progress and optional duration estimates separate through the SDK, HTTP, CLI and Web. Keep older requests and scheduling events readable.
- Restrict forecast conflicts to consumers of the conflicting fields. Record actual and counterfactual fallback reasons separately. See the [guide](../guides/feedback-scheduling.md).

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | branch | passed | Format, types, boundaries, tests and build. Opt-in checks excluded. |
| Live feedback scheduling | branch | passed | Seven real local daemon cases with synthetic hints. Both new policies used native processes. Docker cases exercised shared admission and cleanup. |
| Python SDK and plugins | branch | passed | Offline tests with explicit doubles, including recovery with progress on patched FlashRSI. |
| Production workload evaluation | branch | not_run | Outside this implementation check. |

## Next / open issues
Callers must supply measured round snapshots and a common release timestamp. Keep timing parameters fixed across daemon restarts. No real model speedup or quality claim.
