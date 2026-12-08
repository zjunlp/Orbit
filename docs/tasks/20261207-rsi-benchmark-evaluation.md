# Unified benchmark evaluation for RSI
branch: refactor/rsi-benchmark-evaluation · status: completed · updated: 2026-12-07

## Goal
One integration boundary: frameworks select candidates, splits and samples; Orbit executes benchmark-owned preparation, solving and grading, then delivers evidence after cleanup.

## Changes
- Replace native task delegation with `orbit_evals` and evaluation-provider hooks. Reuse Bench jobs/trials/Runs, request identity, official reports and artifacts; preserve historical records and standalone native framework operation.
- Freeze and fingerprint candidate source plus runtime configuration. Export public task data; keep grader inputs and candidate credentials separate. Restore explicit unset HarnessGrad settings and distinguish benchmark task IDs from answer-file question IDs.
- Add structured CLI submission/waiting and preserve candidates through Web import/clone. Remove the old SDK, worker protocol, executor integration and obsolete controls.
- Framework patches are local commits HarnessGrad `c8ec862` and FlashRSI `9f0faa1`; neither upstream change is published. Runtime dependency preparation remains explicit.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | final implementation | passed | 1,726 tests passed; 46 conditional skips; `VITEST_MAX_WORKERS=4` |
| SDK identity/result/snapshot controls | final implementation | passed | 29 tests; explicit CLI doubles plus real filesystem/hash checks |
| Framework plugin controls | final implementation | passed | HG 15, FlashRSI 10; explicit fake client and local solve-only processes |
| HarnessGrad targeted regression | c8ec862 | passed | 70 tests and 490 import-direction subtests |
| FlashRSI targeted regression | 9f0faa1 | passed | 93 tests and 4 subtests; one optional Harbor dependency skip |
| Real Docker acceptance | final implementation | passed | 21-Run script: empty/oracle, grader authority, identity conflict, cancellation, HG training/eval and OPRO/frozen eval; explicit offline actors |
| Final shim regressions | final implementation | passed | Real FlashRSI frozen eval; real HG unset model versus inherited worker default |
| Resource audit | final implementation | passed | All task-owned validation Runs cleaned; zero leases, queued work or labelled Docker leftovers |
| Installed npm / Python packages | final implementation | passed | npm/npx, pip and uv; wheel/sdist, SDK files, daemon, Web and SIGTERM cleanup |
| Live model / GPU / SWE-bench Verified | final implementation | not_run | Offline controls do not establish model quality or full benchmark parity; SWE adapter remains Lite-test |

An unrestricted parallel verification attempt failed the existing preparation polling deadline; its isolated 18-test suite and the complete bounded-concurrency verification passed without changing the test. An exploratory HG native regression also found two failures reproduced on the unchanged `cf57eae` base: `base_harness.pi` import and unchanged-candidate `n_cached` behavior. They are outside this provider change.

## Next / open issues
Review and merge when requested. Same-host Docker, explicit runtime preparation, compatible text/mean scoring for FlashRSI, and the documented HG capability limits apply. Framework checkpoint-to-Ticket recovery and whole-RSI orchestration are not implemented. See [the interface and controls](../guides/rsi-evaluation.md).
