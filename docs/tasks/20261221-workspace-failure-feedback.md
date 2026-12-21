# Workspace failure feedback
branch: codex/fix-workspace-failure-feedback · status: completed · updated: 2026-12-21

## Goal

Keep the original workspace trace on a caught solver error and give the HarnessGrad improver a usable diagnostic without scoring a failed run.

## Changes

- Preserve the native file byte for byte in the private Agent home. Publish recoverable steps and the error in a truncated ATIF even if the child exits before the first checkpoint.
- Treat an explicit workspace error as invalid in both ordinary and Harbor scoring.
- Pass the exception summary and traceback through report-pinned feedback. Show the summary early enough for clipped CLI observations.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Packaged solver, HarnessGrad channel and CLI improver | 9bbb2bce + working tree | passed | Real CLIs with loopback model responses and simulated job transport. Both template and tuple errors reached the next model request after the task page was read. Also checked successful submission and API failure. |
| Driver, timing and provider tests | same | passed | 67 Python tests, including exact native bytes, a torn line, private permissions and pinned feedback |
| Local solver and Orbit classification | same | passed | Synthetic child failures before trace creation, with long stderr, an unsafe link and a killed child. Each produced an invalid result with a null score. |
| pnpm verify | same | passed | 2294 tests passed, 61 skipped. Both builds passed. |
| Live benchmark and external model | same | not_run | Offline verification only |

## Next / open issues

Repackage the runtime and update the daemon and provider together. Force-killing the entire driver can prevent final collection.
