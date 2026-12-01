# Match benchmark-order reports to their frozen scoring metric
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Make report selection in benchmark-order setup and evidence entry reflect the scoring metric actually required by the policy or frozen template, before users submit an incompatible report.

## Changes
- Expose the immutable report metric in curriculum options through the existing contract, daemon, client and CLI.
- Display metrics in Web report choices and filter admission, evolve and final evidence by the corresponding policy or frozen report metric.
- Preserve ambiguous matching choices and stale drafts for explicit review; the daemon remains authoritative for full execution conditions.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Protocol / Web reproduction | b7eb7cd + tests | failed (expected) | Two checks reproduced absent report metrics in options and inclusion of incompatible final metrics. Real Store and report logic with explicit synthetic model results. |
| Focused regression | working tree | passed | 51 backend and Web tests: metric projection through the HTTP client and CLI; production admission rejection/override; default/policy/dataset metrics; frozen evolve/final matching and retained ambiguous candidates. |
| Initial browser checks | working tree | failed | Two attempts used Playwright's label-retargeted disabled check on an option; switched to the native option state. Another attempt expected the old missing-evidence message; updated the assertion to the new task-file/metric/parent guidance. Product filtering was retained. |
| Browser interactions | working tree | passed | 36 real Chromium interaction checks against explicit synthetic API/model evidence, including metric selection and overrides, preserved stale choices, same-metric ambiguity, frozen evolve/final filters and existing draft/correction workflows. Reviewed 320/390px light/dark metric controls; no overflow. |
| Full pnpm verify | working tree | passed | Format, lint, types, boundaries, Python syntax, 1869 tests passed / 53 opt-in skipped, build. |
| Real Docker / model / order-effect study | working tree | not_run | This change affects read-only options and Web selection, not execution, authentication or scheduling. Synthetic results verify compatibility behavior, not model improvement or an order effect. |

## Next / open issues
Completed. All execution conditions and provenance still require daemon validation. Existing plans, reports, evidence and budgets remain unchanged; no new comparison is needed solely for the added options field. Continue broader resource scheduling and RSI workflow review.
