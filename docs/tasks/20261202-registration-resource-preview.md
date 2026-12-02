# Review benchmark resource overrides before registration
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Make resource-file precedence visible while adapting a tutorial or importing a benchmark definition, without claiming final execution readiness.

## Changes
- Return the file already read and validated by registration checks; preserve absent legacy previews and explicit no-file states.
- Show defaults and inherited per-task file values in Web with search, pagination and narrow layouts; CLI text summarizes defaults and JSON retains the file.
- Explain solve override order, explicit timeout priority, independent verify/service budgets and the tutorial's zero-GPU override in generated README and guides.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression reproduction | `d2cbed5` | passed | Resource-file preview absent from checks and CLI |
| Related tests | working tree | passed | 26 registration/scaffold/daemon tests; read-only file refresh, legacy/no-file distinction and CLI summary |
| Chromium | final working tree | passed | Explicit fixtures cover default/task inheritance, 12 entries with search/pages, input invalidation, refreshed file values, no-file/old-daemon states and long IDs in 320px light/dark; screenshots reviewed |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,080 tests (49 scripts + 1,631 Orbit + 400 Web), 54 conditional skips and production builds |
| Actual daemon / CLI / built Web | final working tree | passed | Both adapter and manifest tutorials: actual task enumeration, CLI JSON/text and Web resource values agree; explicit create-only registration, conflict protection and 320px review pass; no Jobs/Runs created |
| Docker/GPU/model execution | working tree | not_run | Registration preview uses task enumeration only; scheduling/execution unchanged |

## Next / open issues
File previews are not frozen execution requests; the daemon validates current files again when registering and submitting.
