# Select tasks for calibration and copied evaluations
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep calibration sampling fast on large catalogs and let users keep valid selections when a copied task is retired.

## Changes
- Append supported task IDs to each suite in order without copying the growing array on each iteration.
- Show unavailable manual selections and remove them only on request. Preserve selection order and leave an empty selection empty. Keep file and sample-plan constraints.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Calibration | before and after | passed | With a simulated single-suite catalog of 16,000 tasks, preparing a three-task sample took 1,152 ms and 6 ms respectively. Outputs matched for 2,220 combinations of ranking, suite and count. |
| Chromium | working tree | passed | Simulated supported, unsupported and missing tasks, all unavailable, search, paging, a narrow viewport, task file and frozen plan. The submission retained only the two requested valid tasks in their original order. |
| Startup test fixture | working tree | passed | Reproduced two unrelated failures on the unmodified baseline. Run recovery on a fresh service before startup. Both cancellation assertions passed with the shutdown guard unchanged. |

## Next / open issues
Timing excludes downloading tasks and starting workloads.
