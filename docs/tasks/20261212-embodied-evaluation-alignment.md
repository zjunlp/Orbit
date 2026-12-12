# Embodied evaluation protocols and coverage
branch: feat/embodied · status: completed · updated: 2026-12-12

## Goal
Match the public evaluation methods of all 32 integrated embodied benchmark families and make the
scope of each result visible. Keep published model-specific settings available where they differ.

## Changes
- Update source and dataset pins, task catalogs, reset plans, observation and control conventions,
  termination and scoring. The [compatibility guide](../guides/embodied-compatibility.md) lists the
  scope of each protocol and the remaining restrictions.
- Freeze optional coverage, grouping and seed quotas in the official rule. Preserve scene identities
  and companion metrics in reports. Distinguish completed short jobs from full evaluations.
- Add explicit expert replacement planning and cross-report tools for multi-suite results.
  Keep the selected attempts of prior revisions intact.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | working tree | passed | Format, lint, type checks, boundaries, Python parsing, tests and build. 1,755 tests passed and 46 skipped. |
| Embodied SDK | working tree | passed | Python 3.11 ran 248 tests with the pinned RoboDojo checkout. Python 3.8 passed with two optional cases skipped. |
| Native adapter tests | working tree | passed | 111 tests, including the RoboCasa365 registry. Seven image-dependent cases skipped on the host ran in the G0.5 and SeeNav images using synthetic policy outputs. |
| Protocol regression tests | working tree | passed | Synthetic reports exercise partial, duplicate, fixed-denominator and paired-seed cases. |
| RoboTwin GPU | working tree | passed | Clean and Randomized each accepted a scene through the expert, reset the policy, checked observations and executed one fixed control. |
| Native CPU simulations | working tree | passed | MT50 reset and control across all 50 tasks. CALVIN reached the 360-step limit. LIBERO, Plus, Mem and PRO ran fixed-action episodes. RLBench verified MT100 and RVT replay including invalid action handling. |
| Task and scoring checks | working tree | passed | Real release catalogs, simulator builders, selected CPU steps and synthetic scores as applicable. Agent checks include CPU replay and planning with placeholder image identities. |
| Full model suites | working tree | not_run | Some protocols require additional hardware, licensed data or external evaluation services. |

## Next / open issues
Verify full suites on supported hardware. EFE requires host namespace and network support.
RLE-Bench task05 and task09 remain unavailable. CLBench accepts external skill files but
does not implement automatic distillation. RobotAgentBench controls robot calls only.
See the compatibility guide for asset gaps, generated scenes and task-specific limitations.
