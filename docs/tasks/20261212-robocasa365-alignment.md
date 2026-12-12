# RoboCasa365 task and evaluation alignment

branch: feat/embodied · status: completed · updated: 2026-12-12

## Goal

Match the published Multitask selection and the pinned simulator's scoring rules. Make the
remaining environments available with an explicit distinction between native and Orbit limits.

## Changes

- The [native preparation guide](../../examples/bench-adapters/embodied/benchmarks/robocasa365/README.md)
  covers profile `/3`, RoboCasa `8471065f` and the RoboCasa OpenPI fork `5a6beda9`. Regenerate
  registrations and plans. Preserve prior references and results.
- Default to `target50` on `pretrain`. The planner expands 50 reset indices per selected task
  with `--all-initial-states`. The report averages valid episode scores within each task, then
  weights contributing tasks equally. Incomplete reports remain marked partial.
- Use the 317 native step limits directly for all five policy integrations, including GigaWorld
  whose author recipe allows an extra 50%. Check simulator files before solving.
- Keep `all_tasks` at 317. Opting into `full365` adds the other 48 composite environments with
  an explicit Orbit limit of 7,200 steps, the highest registered composite limit.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Repository and Python tests | /3 | passed | `pnpm verify` with Python 3.11 and the pinned catalog. The 24 focused tests passed on 3.8 and 3.11. |
| Registry and planning | /3 | passed | Three common recipes, both splits, 15 selections. Six target plans contained 2,500 samples each. Xiaomi and GigaWorld matched the same limits across all four selections. |
| CLI preparation and submission checks | /3 | passed | Default and extended registrations exposed 50 and 365 tasks. Plans contained 2,500 and 18,250 unique samples. |
| Docker and model configuration | /3 | passed | Refreshed three simulators and the OpenPI service on cached dependencies. Checked all three simulator profiles and local OpenPI, GR00T and Diffusion Policy registrations. |
| CPU simulator checks | 8471065f | passed | Reset, three cameras and one control step. Native Gym passed 364 of 365. The SDK passed all 48 extensions plus OpenDrawer and DrinkwareConsolidation, whose native reset drops its observation. |
| PrepareCoffee regression | 1.0.1 → 8471065f | passed | With synthetic sensor inputs the updated native success check rejects starting before placing the cup and accepts the correct order. |
| Real OpenPI and Diffusion Policy calibration | /3 | passed | Two tasks per model exercised success and the step limit across four valid episodes. Independent CPU verification and rescore agreed. Cleanup and lease release confirmed. |
| Full Multitask inference | /3 | not_run | GPU checks were limited to a small integration sample. A full comparison requires 2,500 episodes per model. |
| Additional SDK suite on Python 3.8 | /3 | failed | An unrelated RoboDojo test calls Python 3.9's Path.is_relative_to. The focused RoboCasa365 tests pass on 3.8 and 3.11. |

## Next / open issues

Each sample starts in a fresh environment for independent scheduling. Upstream runners may
reuse environments and even repeated native resets with the same seed can differ. For example,
in BoilEggs the upstream [counter](https://github.com/robocasa/robocasa/blob/8471065f52d088a0070d310c0d6ed599d099089e/robocasa/models/fixtures/counter.py#L813)
deduplicates XML elements with a set. The same random index can select a different physical
region across processes. Orbit preserves that upstream behavior. Full model evaluations remain untested.
