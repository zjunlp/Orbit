# Explain exhausted benchmark-order budgets and the available next steps
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Show a known budget overrun separately from missing usage or incomplete evaluation evidence, so users are not told to repeatedly attach corrections that cannot reopen a frozen comparison.

## Changes
- Derive budget diagnostics from the existing frozen plan and active evidence; retain all previous attempts and existing cost rules.
- Give Web and CLI accurate next steps for per-stage budgets and the shared final reserve.
- Reuse the comparison editor and explicit accounting correction flow without overwriting drafts or changing plan limits.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial reproduction | b73244d | passed | Real SQLite, production evidence validation and Chromium with synthetic model evidence: a fully known final overrun still invited waiting and repeating corrections. No Docker/model used. |
| Initial focused check | working tree | failed | New fixture appended records at the same fake timestamp and assumed random IDs preserved insertion order; advancing the fixture clock fixed the ordering assertion. No production fix was needed. |
| Budget / CLI / HTTP regressions | working tree | passed | 31 checks cover distinct stage limits, cumulative finals, retained costs, exact limits, unknown usage, independent invalidity and eligible accounting correction. |
| Web workflows | working tree | passed | 32 unit checks and 33 real Chromium checks with synthetic APIs; repeated corrections remain over budget, independent validity stays visible and New comparison preserves the draft. Light/dark mobile screenshots reviewed. |
| Skill validation | working tree | passed | Canonical evolution skill validates with explicit over-budget next steps. |
| Full `pnpm verify` | working tree | passed | 1718 tests passed, 42 skipped; formatting, lint, types, boundaries and build passed. |
| Production projection / Web | working tree | passed | Real SQLite and production evidence validation through rebuilt Chromium UI, with local API interception and synthetic model evidence. Repeated correction retains the overrun and all history; New comparison preserves the draft and original plan. No daemon/model/Docker execution claimed. |
| Full staged cross-review | working tree | passed | Reviewed all 15 files; original admission, costs, validity and correction restrictions are preserved. |
| Docker / model | working tree | not_run | Changes affect diagnostics and navigation, not execution or authentication; the preceding iteration passed real Web/daemon/Docker integration. |

## Next / open issues
A frozen plan's budget is not editable. Retained attempts remain charged; accounting updates only reflect independently verified usage changes, and do not establish a benchmark-order effect.
