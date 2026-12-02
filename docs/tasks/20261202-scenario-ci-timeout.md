# Real-adapter integration test deadlines
branch: fix/scenario-submission-ci-timeout · status: completed · updated: 2026-12-02

## Goal
Make scenario submission/recovery integration tests reliable under CI CPU contention without weakening their behavior checks.

## Changes
- Identify the post-merge main failure separately from the successful PR check: the frozen-scenario queue/replacement/recovery test exceeded Vitest's default five-second deadline. Both commits contain the same tracked tree.
- Reproduce the failure with related integration suites running concurrently on one CPU; reviewed-version admission and the daemon's multi-request task/method rejection check also exceeded five seconds.
- Give the seven real-adapter scenario submission/recovery checks and the daemon's multi-request task/method check the existing 30-second integration deadline. Preserve all assertions, production timeouts and the default deadline for other tests.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| [Original PR CI](https://github.com/zjunlp/Orbit/actions/runs/46911697365) | `b3d59a5` | passed | Frozen-scenario lifecycle test completed in 2.889 seconds |
| [Original main CI](https://github.com/zjunlp/Orbit/actions/runs/46912380143) | `e8f49fc` | failed | Same test exceeded its five-second deadline; one failing test, subsequent SDK/package steps skipped |
| Before-fix CPU contention control | `e8f49fc` | failed | 3 timeouts, 68 passes across submission/daemon/policy-calibration suites on one CPU with three workers; real adapters/HTTP/SQLite, explicit execution/resource fixtures |
| Initial three-test adjustment | working tree | failed | 70 passes; the same deadline affected the generic/calibration identity check, so deadlines now consistently cover the real-adapter scenario group |
| Corrected CPU contention control | working tree | passed | Same one-CPU/three-worker suites: all 71 tests passed. Admission/recovery/task-method checks completed in 8.316/9.030/6.282 seconds with every original assertion retained |
| `pnpm verify` | working tree | passed | Format/lint, types, boundaries, Python syntax and build; 2,108 tests (50 scripts + 1,656 Orbit + 402 Web), 54 conditional skips |
| Real Docker / GPU / model jobs | working tree | not_run | Only test deadlines change; existing execution fixtures remain explicit |

## Next / open issues
Verify both the repair PR and the subsequent main-push workflow before reporting CI restored.
