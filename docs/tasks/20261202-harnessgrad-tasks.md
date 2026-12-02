# HarnessGrad per-task execution
branch: feat/harnessgrad-tasks · status: completed · updated: 2026-12-02

## Goal
Let HarnessGrad retain its RSI loop and round aggregation while Orbit launches each native task/trial as a separate Run.

## Changes
- `orbit harnessgrad-task` accepts bounded native task JSON, preflights the prepared Python/interface/candidate, and compiles one ordinary process Run; optional submission UUID uses the existing recoverable API.
- Packaged `OrbitTrialExecutor` supplies native `trial_executor`, asynchronous submit/collect, lookup and cancellation; checks receipt identity, preserves native results/dispatch and reports infrastructure failures as invalid without scores.
- Native sandboxing, verification, candidate `.state`, source binding and Orbit cleanup are preserved; missing Docker observations use the native probe inside the task Run. No Orbit-owned evolution loop.
- Document per-task ownership, runtime preparation and unsupported live Python enforcement objects; retain the whole-experiment entrypoint.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Focused contract/adapter tests | working tree | passed | Task schema/encoding, receipt association, explicit CLI/dispatch doubles; 16 Python SDK cases |
| Native task/round controls | working tree | passed | HarnessGrad 4f30759: two caller-owned rounds with two parallel task Runs each, distinct candidate identities and native result/dispatch aggregation; explicit offline actor |
| Native Docker lifecycle | working tree | passed | Scripted service probe, real container observation/verification, same-UUID replay/conflict, active task/service cancellation, confirmed cleanup and lease release |
| Source and failure controls | working tree | passed | Changed candidate refused before dispatch; ignored nonsecret dotenv fixture excluded by snapshot; original admission invalid retained without score |
| pnpm verify | working tree | passed | Formatting, types, boundaries, 342 Python syntax checks, 50 script + 1530 Orbit + 396 Web tests, build; 54 opt-in tests skipped |
| Installed package | working tree | passed | Offline tarball install, CLI/SDK path and imports, asset equality, exports, HTTP/Web and doctor checks |
| Live-model/GPU/remote tasks | working tree | not_run | Bounded CPU development controls; no claim of model performance, remote path transport or cross-process budget-broker support |

## Next / open issues
The caller must explicitly supply the executor at its evaluation call site. Live budget, visual and diagnostic authorization objects are rejected rather than dropping their enforcement. Live-model, GPU and remote-path validation remain future work.
