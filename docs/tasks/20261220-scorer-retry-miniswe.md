# Bounded scorer retries and MiniSWE editor completion
branch: feat/shared-fifo-dmx · status: completed · updated: 2026-12-20

## Goal

Recover from transient invalid scoring without selecting on scores. Make the editor finish its work within its native turn budget.

## Changes

- Opt in through `ORBIT_BENCH_SCORER_RETRIES`. Repeat a separate verifier against the same solve, or preserve and repeat an entire runner-owned attempt. Wait for cleanup, follow job cancellation and retain the original evidence.
- Distinguish these retries in the shared API response, CLI and Web history.
- Use a dedicated editor instruction and bounded tool observations with remaining turns. Require a native submission for both file changes and structured reviews. Solver prompts are unchanged.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Packaged MiniSWE and editor sandbox | 8d1e3a33 + working tree | passed | Synthetic responses, including a structured review |
| Isolated daemon and process runs | same | passed | Synthetic scorer failures, successful retry in both modes, zero protection, exhaustion, cleanup |
| Real Docker and editor | same | passed | Both methods submitted changed candidates, including structured review, and completed a live next-round evaluation on both adapters |
| Focused Vitest | same | passed | 93 tests including job cancellation, snapshot permissions and link checks |
| pnpm verify | same | passed | 2294 tests passed, 61 skipped, builds passed. Earlier runs caught a fixture type, an incomplete task link and an overly restrictive test umask. |

## Next / open issues

Real-run verification covered successful scoring. Retry failures were injected in an isolated process fixture. A runner retry consumes another solver invocation. No result from a valid score is replaced.
