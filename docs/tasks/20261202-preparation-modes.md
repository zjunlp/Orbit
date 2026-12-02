# Clarify benchmark preparation modes and definition inputs
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Make automatic downloads, manual native setup and existing-definition import distinct before users start preparation.
Ensure the visible definition input is the one submitted when revisiting old preparations.

## Changes
- Describe manual resources accurately in the shared catalog and CLI/Web preparation flow, with a visible setup notice and matching action.
- Use one definition field, restoring both legacy input forms with the backend's precedence.
- Explain skipped steps during import, omit unused recipe/download inputs from import submissions and restore the current draft when import is cleared.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Source review | `a240b7e` | passed | Manual resources receive automatic-download step text; Web always labels new submission as download; duplicate definition fields let a hidden registrationFile override the visible recipe input |
| Preparation checks | working tree | passed | 16 existing protocol/integration tests, including coverage of manual versus downloadable steps and CLI descriptions across every recipe; local fixture downloads/imports are not upstream validation |
| Intermediate full verify | working tree | failed, corrected | New browser fixture omitted defaulted input fields; constructing it with the shared PreparationInput schema fixed the type error |
| Chromium regressions | final working tree | passed | 12 explicit API/Run fixture workflows, including manual setup, import/draft switching, omission of unused inputs, legacy and conflicting paths, selected-record guards and 320/390px layouts; no unexpected requests or page errors |
| Real built Web | final working tree | passed | Actual isolated daemon and one manual-only preparation Run: clear setup action, real missing-input status, refresh/reload, confirmed cleanup/released lease and empty ledger; no downloads, registrations or evaluations |
| Screenshot review | final working tree | passed | Desktop and mobile preparation views inspected; manual guidance remains readable on a narrow screen |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,024 tests (49 scripts + 1,579 Orbit + 396 Web), 54 conditional skips and production builds |
| New native benchmark/GPU/model checks | working tree | not_run | Preparation behavior and descriptions changed; no new native runtime or benchmark validity claim |

## Next / open issues
Native setup for manual families remains the user's prerequisite; this change does not add automatic installers.
Continue auditing historical resource-failure evidence against the request used by each Run.
