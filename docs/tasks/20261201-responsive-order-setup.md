# Keep order setup responsive and preserve the reading position
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Give clear loading and retry feedback when setting up benchmark orders, avoid repeated automatic admission scans in one request, and respect scrolling during an asynchronous action.

## Changes
- Distinguish pending, failed and retained data in the order page and its setup editor.
- Reuse automatic admission snapshots only within one synchronous plan-creation request, without changing ambiguity or evidence checks.
- Cancel pending automatic keyboard focus when the user scrolls with the mouse wheel; retain completion feedback.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Automatic admission regression | final backend tree | passed | 46 targeted tests and backend typecheck; single lazy scan across stages/guards, explicit-reference zero scan, unchanged plan digest and ambiguity/rejection behavior across requests. |
| Loading/error Chromium | final Web tree | passed | 8 real Chromium checks with synthetic GET responses, 29 related unit/SSR tests and Web typecheck. Initial failures, delayed setup, independent retries and retained list/detail/drafts verified; 390px light/dark screenshots inspected. |
| Wheel/focus Chromium | final helper tree | passed | 9 real Chromium checks with synthetic API responses; real wheel input preserves the reading position while completion feedback and uninterrupted keyboard focus remain available. |
| Full `pnpm verify` | final tree | passed | Formatting, lint, types, boundaries, 1,637 tests and build; 41 opt-in tests skipped. Existing build warnings remain. |
| Real Docker / model | final tree | not_run | No execution or authentication changes; preceding task validated real Web/Docker flows. |

## Next / open issues
Request-local snapshots do not bypass evidence validation or cache data across requests. This iteration does not measure RSI or benchmark-order effectiveness.
