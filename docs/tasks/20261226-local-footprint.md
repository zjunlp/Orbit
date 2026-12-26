# Protect existing paths when configuring storage and listing benchmarks
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep valid storage settings and shared directory permissions intact. Avoid writing Python bytecode into an installation or benchmark checkout during adapter calls.

## Changes
- Validate existing `runs` and `bench` entries on the proposed data root before creating state or saving a setting. Use the same check at startup.
- Tighten an external `cache` only when its `bundles` directory is real and owned by the current user. Keep conflicting entries visible in doctor.
- Set `PYTHONDONTWRITEBYTECODE=1` in the adapter process environment.
- Create homes for opt-in Docker tests only when their suites run.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Six regression cases | before fix | failed | The CLI accepted conflicting destinations, permission repair changed unrelated cache directories and Python wrote bytecode. |
| Storage, private state, paths and adapter process suites | working tree | passed | 58 tests with isolated directories, real Python imports and a simulated foreign owner. Reran outside the sandbox after Node child output was blocked. |
| Offline CLI and PostTrainBench | working tree | passed | Checked a linked flat home, explicit root aliases and a rejected relative target. Listed a synthetic task from writable and read-only copies without bytecode. |
| Orbit typecheck, focused Biome and module boundaries | working tree | passed | No additional runtime dependencies. |
| Disabled integration tests | working tree | passed | 62 opt-in checks across 21 suites skipped as expected. Isolated temporary directory contained no test homes, down from four. |
| Remote downloads and container execution | working tree | not_run | Used disposable local fixtures. |

## Next / open issues
Python interpreters that ignore environment settings may still require `-B`. Existing caches are left in place.
