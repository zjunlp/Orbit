# Web navigation with unavailable browser storage
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Keep navigation, Run updates and display controls usable when optional browser storage or desktop notifications fail.

## Changes
- Treat scroll persistence as best effort so a full quota cannot interrupt routing or list restoration.
- Keep theme, sidebar and diff preferences in the current view when persistence fails; reject invalid saved display values.
- Prevent optional notification failures from blocking Run stream updates and explain unsuccessful notification-setting writes.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Scroll and notification regressions | working tree | passed | 6 targeted tests cover navigation persistence failures and notification-setting errors. |
| Chromium storage failures | working tree | passed | 10 checks with explicit synthetic API/stream: normal persistence, quota errors, denied storage, navigation/back, display controls and live Run updates despite notification failure. |
| `PYTHONPATH=<temporary CI-matching Python dependencies> pnpm verify` | working tree | passed | 1,496 tests, 40 opt-in skips and complete builds/checks. An older snapshot test now partially mocks its async read while retaining the actual preference hook. |

## Next / open issues
Optional preferences cannot persist when browser storage is unavailable; current-view controls still work. Required frozen task-file recovery keeps its existing explicit restore-or-remove behavior.
