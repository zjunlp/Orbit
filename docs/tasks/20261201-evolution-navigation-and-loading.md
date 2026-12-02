# Preserve active environment setup and reduce order-option loading work
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Keep asynchronous environment creation from replacing newer user choices, avoid loading unrelated evaluation reports, and make completed actions and final dataset comparisons easier to follow.

## Changes
- Bind automatic navigation to the environment form and selection that initiated creation.
- Retain a visible completion link while switching Evolution workflows; existing Run records remain authoritative.
- Select completed jobs with frozen task metadata before parsing jobs or loading reports, retaining full evidence validation.
- Preserve keyboard continuity after successful preview/evidence actions and identify final datasets while reading narrow-screen matrices.
- Wait for actual persisted trial transitions in the scenario staging regression; require confirmed cleanup and released leases before the real browser check reports success.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Environment creation Chromium | final product tree | passed | 11 checks using synthetic HTTP responses and real Chromium: delayed preflight/POST, hidden/reopened forms, selection history, workflow/recovery context and blocked storage; desktop/mobile light/dark inspected. |
| Curriculum option filtering | final product tree | passed | 41 targeted tests and backend typecheck. Private SQLite fixture with 10,000 unrelated jobs/reports retained identical output while avoiding their Job/report parsing and report reads; SQL still scans records. |
| Keyboard feedback and final matrix | final product tree | passed | 339 Web unit/SSR tests, typecheck, 8 scenario and 31 curriculum Chromium checks with synthetic HTTP evidence. Current-context keyboard focus, late-response isolation, same-benchmark dataset identities and mobile light/dark scrolling verified. |
| Full `pnpm verify` | first integrated tree | failed | The prior scenario snapshot regression exceeded its default one-second poll window while real adapter subprocesses staged two Runs serially. Replaced that window with a pass-through observer of persisted trial results, retaining the existing overall timeout and strict assertions. |
| Full `pnpm verify` | final tree | passed | Formatting, lint, types, boundaries, 1,632 tests and build; 41 opt-in tests skipped. The corrected 17-test submission suite also passed separately. Existing build warnings remain. |
| Real Web / Docker | final tree | passed | 10 Chromium checks against a private daemon: real same-container command reuse, delayed creation across workflows, scenario generation/control calibration/version handoff, order setup and 390px layouts. Every retained test Run ended with confirmed cleanup and a released or absent lease; no model calls. |

## Next / open issues
Hiding a form does not cancel an explicitly requested creation. This iteration adds no automatic resubmission or new execution path. Formal RSI and order-effect experiments remain separate validation work.
