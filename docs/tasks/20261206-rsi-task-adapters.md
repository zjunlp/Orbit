# Framework-neutral RSI task execution
branch: feat/rsi-task-adapters · status: completed · updated: 2026-12-06

## Goal
Execute framework-owned tasks through ordinary Orbit Runs, return native results after confirmed cleanup, and remove the redundant HarnessGrad command. Preserve upstream RSI algorithms.

## Changes
- Installable Python TaskClient, durable input tickets and versioned JSON request/result artifacts; reuse submit/lookup/wait/cancel/artifact APIs and the existing Run/lease state machine.
- Add generic submit --request-id and sdk-path; remove harnessgrad-task, its private contract and legacy SDK/demo assets. Preserve historical Runs/artifacts.
- HarnessGrad optional factory at native evaluate/trial_executor; native observations can run under their own lease without bypassing admission. Candidate/platform digests, native sandbox limits, dispatch and invalid-result semantics are retained.
- FlashRSI optional Target rollout factory with pinned Snapshot/config/executor, ordered native Trajectories and pre-dispatch capability checks. Worker edits and algorithms stay native. Ordinary questions use Docker; supplied_context uses the original environment executor, container bootstrap and model-only proxy under a process Run.
- Credential references survive native saved-config redaction. FlashRSI model credentials use environment-name references; native task input files remain private. Recovery uses the original UUID/ticket; cleanup must finish before results return.
- Companion upstream patches: HarnessGrad 256f94e (feat/orbit-task-executor), FlashRSI fc59599 plus documentation f56812c (feat/task-executor). No changes under methods/ or flashrsi/algorithms/.
- Internal guide and reproducible offline controls; root READMEs unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| pnpm verify | working tree on bcb298b | passed | Format/lint, types, boundaries, 354 Python files parsed, 2,092 tests passed, 54 conditional tests skipped, production build. Use prepared isolated Python test dependencies; an invocation without them failed on missing websockets |
| SDK contract/recovery checks | working tree | passed | 14 explicit CLI-double/capability tests plus Python/Zod compatibility; credential-reference and Ticket path checks included |
| Installed npm package and Python SDK | packaged working tree | passed | Installed CLI/HTTP/Web/assets; retired commands rejected; real doctor passed 20 checks; SDK built/installed offline from npm asset |
| Native driver parity through installed CLI/SDK | working tree | passed | Offline HarnessGrad driver/raise_step_cap: four native trials; FlashRSI CLI/OPRO: five question tasks. Native scores agree, actor exits/dispatch verified, cleanup done and leases released. Scripted actors/workers, no model calls |
| Native FlashRSI supplied_context | working tree | passed | Five tasks through original container bootstrap and model-only proxy; native/Orbit OPRO results agree. Unrelated origin denied with HTTP 403, native /task working directory retained, all child resources removed and leases released. Fixed offline dependencies and reproducible image-preparation script; no model calls |
| Real lifecycle controls | installed SDK | passed | Eight task-owned Runs: exact replay, injected lost ack after real submission, early/running/async cancellation, timeout, child execution failure, corrupted input. Confirmed actual child container/network/volume IDs removed and child processes stopped |
| HarnessGrad focused regression | 256f94e | passed | 358 tests for factory lifetime, native admission, aggregation and experiment interfaces |
| HarnessGrad broader regression | base 4f30759 + patch | failed | 386 passed / 490 subtests passed; one existing incomplete isolated-platform fixture lacks base_harness.pi. Separate parser suite: 14 passed, existing --round abbreviation conflicts with --round-task-selector. Both failures reproduced from untouched HEAD |
| FlashRSI focused regression | fc59599 | passed | 67 passed, one conditional skip; optional execution, pinned batches, config persistence and native algorithm/runner behavior |
| Live models / GPUs / other FlashRSI environments | working tree | not_run | Harbor, AppWorld and browser tasks rejected before submission. No paid/model benchmarks invoked; bounded synthetic controls do not establish dataset-wide compatibility |

## Next / open issues
Extend remaining FlashRSI environment adapters while preserving native network/setup/grading; transfer live HarnessGrad budget/visual/diagnostic semantics before enabling those modes. Multi-node task inputs and phase-aware whole-RSI orchestration remain future work. No changes pushed or merged into the original checkouts.
