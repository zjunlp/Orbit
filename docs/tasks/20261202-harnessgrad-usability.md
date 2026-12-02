# HarnessGrad launch and result usability
branch: feat/harnessgrad-infra · status: completed · updated: 2026-12-02

## Goal
Make routine HarnessGrad submission, prerequisite diagnosis and native result retrieval work with minimal caller bookkeeping.

## Changes
- Validate checkout, Python 3.12+ and upstream config/preset/scenario arguments before submission. Resolve interpreter directory aliases while preserving the selected venv and its dependencies.
- Use the Orbit ID as the default native ID; retain explicit IDs. Atomically publish an execution receipt at startup and exit, including setup failures, with native curve references.
- Add `orbit harnessgrad-result <id> [--json]` over existing APIs, preserving native fields and missing/invalid results. Handle in-progress JSONL tails, bounded reads, old receipts and ambiguous/truncated legacy listings explicitly.
- Print submitted IDs to stderr before waiting, keep JSON stdout parseable, and update the guide's subprocess example so callers only track the Orbit ID.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Focused regressions | final working tree | passed | 13 tests for interpreter/config checks, artifact retrieval, partial/invalid curves and bounded legacy discovery; process/HTTP doubles are explicit |
| Native preflight | final working tree | passed | Pinned upstream `9137d64c6002c46e2cc1a831a7fddc0b3811f26f`; config/preset and native help work; seven invalid setup/argument cases create no Runs |
| Native RSI control | final working tree | passed | Mock actor and scripted method, H0 + two rounds with a real candidate edit; automatic native ID, jobs=2, actual Bubblewrap/systemd limits, original curve retrieval and released lease |
| Native virtual environment | final working tree | passed | Active venv selected through a home-directory alias; a dependency installed only there imports successfully inside the real sandboxed actor |
| Native Docker service / stdin submission | final working tree | passed | Streamed RunSpec, scripted service fixture, H0 + one measurement, native independent verification, custom ID with spaces and original curve fields; no owned Docker resources after cleanup |
| Runtime refusal / older receipts | final working tree | passed | Direct RunSpec with unsupported Python fails with exit 2, a readable startup receipt, no curve and a released lease; previous bridge service results remain readable |
| pnpm verify | final working tree | passed | Format/lint, types, boundaries, Python syntax, 49 script + 1095 Orbit + 210 Web tests and build; 32 opt-in tests skipped; declared CI Python dependencies in an isolated environment |
| Installed package smoke | final working tree | passed | Offline installation away from the checkout; packaged bridge, plan, preflight and result entrypoints, CLI/npx, exports, HTTP/Web and 19 real doctor checks |
| Live-model/GPU RSI | final working tree | not_run | Controls use explicit offline fixtures, no external model or GPU |

## Next / open issues
Ready for review on the task branch. Native resume and aggregate driver/verifier resource caps remain outside the bridge; live-model/GPU experiment validation requires prepared resources.
