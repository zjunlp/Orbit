# Integrate RSI task adapters with main
branch: feat/rsi-task-adapters · status: completed · updated: 2026-12-07

## Goal
Merge task execution adapters with current main, preserve workflow retirement and Python distribution, verify installed integrations, and update bilingual onboarding for the authorized main merge/push.

## Changes
- Reconcile CLI/contracts and documentation with the six retired workflows, current Web and npm/Python packaging. No changes to main's daemon, Run lifecycle, resource scheduler or Web implementation.
- Replace Python package smoke checks for removed HarnessGrad commands with generic SDK/API checks; retain literal argv, daemon, Web and signal validation.
- Update English/Chinese and package READMEs with task boundaries, native commands, optional upstream hooks and supported scope. Document source installation before the next package release.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Main compatibility | main 930b68d + adapters 1c4e85b | passed | Conflicts resolved; main re-fetched unchanged before final integration; retired workflows remain absent |
| pnpm verify | integrated working tree | passed | Format/lint, types, boundaries, 355 Python files parsed, 1,694 tests passed, 46 conditional skips, production build; isolated Python test dependencies |
| Embodied SDK CI check | integrated working tree | passed | 210 passed, one conditional skip using prepared requirements-ci dependencies |
| Initial embodied SDK attempts | integrated working tree | failed | Restricted invocation stopped waiting for a local WebSocket listener; host Python rerun lacked openpi-client. Prepared CI environment then passed without code changes |
| Installed npm package | packaged working tree | passed | CLI/API/Web, SDK imports/assets, request-id option, removed commands, licenses and private daemon cleanup; 20 real doctor probes |
| Python distribution | packaged working tree | passed | Wheel/sdist build and strict metadata checks; real pip/uv installation, sdist rebuild, SDK imports, argv, API/Web, PID/signals and cleanup without system Node/npm |
| Native driver parity | installed CLI/SDK; HG 256f94e, FlashRSI f56812c | passed | Four HarnessGrad trials and five FlashRSI ordinary questions; native driver/method/OPRO scores agree, native actors succeed, results return after cleanup |
| Native supplied_context parity | installed CLI/SDK | passed | Repeated native-driver controls with FlashRSI container bootstrap and model-only proxy; unrelated origin rejected with HTTP 403; results, cleanup and leases checked |
| Real lifecycle controls | installed CLI/SDK | passed | Eight Runs: replay, lost acknowledgement injected after real submission, early/running/async cancellation, timeout, failure and corrupted input; actual child resources/processes removed |
| Final resource audit | installed CLI/SDK | passed | All control Runs terminal with cleanup done and leases released; no remaining Docker containers/networks/volumes/images carrying the private test home label |
| Live models / GPUs / remote task staging | integrated working tree | not_run | Offline scripted controls establish transport/native execution parity only; remote staging and other FlashRSI environments remain unsupported |

## Next / open issues
Companion framework executor patches remain separate and must be installed in the framework checkout. This integration does not publish an npm/PyPI release. Whole-RSI orchestration and additional environment adapters remain future work.
