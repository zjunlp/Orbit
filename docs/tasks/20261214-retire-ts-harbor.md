# Retire the TypeScript Harbor executor
branch: codex/retire-ts-harbor · status: completed · updated: 2026-12-14

## Goal
Keep one official Trial per attempt for direct Harbor tasks and the three bundled bridges.
Preserve native adapters, existing reports and the Run lifecycle.

## Changes
- Removed the TypeScript solve, verify, artifact transfer and Compose translation paths.
  The adapter still inspects task resources and imports verifier and trajectory evidence.
- Require official configuration on frozen snapshots. Reject Harbor rescore before changing the stored verdict.
  See [registration migration](../guides/benchmark-resources.md#harbor-task-registrations).
- Pin prepared images before the Trial and read native bridge metrics and reviews from its output.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Task discovery | 594b29e7 vs retirement branch | passed | Compared task IDs and support flags across all four direct recipes and three bridges. EFE remains excluded without host namespace approval. |
| Docker controls | Harbor 0.27.0 | passed | TextArena and a published Terminal-Bench 4 task, oracle and empty. Separate and shared verification, TextArena conversation files, WANDR prepared-image empty with twelve metrics. Confirmed cleanup. |
| Bridge replay | Harbor 0.27.0 artifacts | passed | Re-imported saved FrontierSWE and RLE task08 oracle and empty Trials. Scores, validity, metrics and reviews matched, including 24 RLE rubric items. No new simulation. |
| Historical rescore | retirement branch | passed | Frozen direct and bridge snapshots rejected before any trial mutation. Synthetic jobs with a real store. |
| `pnpm verify` | retirement branch | passed | Orbit 1,469 passed, 46 opt-in tests skipped. Web 286 and scripts 8 passed. |
| SDK and adapters | retirement branch | passed | 211 embodied SDK tests and 18 RLE protocol tests, including explicit doubles. |
| Packaging | retirement branch | passed | npm smoke, Python build, strict twine check and wheel smoke. |
| Paid calls, GPU, EFE simulation | — | not_run | External services, hardware or host namespace access required. |

## Next / open issues
Harbor rescore is unavailable. Submit a new job for repeat measurements. Discovery does not imply full-suite calibration.
