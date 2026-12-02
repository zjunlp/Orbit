# Make Run facts and benchmark instructions easier to use
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Reduce cramped mobile details and make individual benchmark commands easy to copy without selecting an entire guide.

## Changes
- Stack Run fact labels above values on narrow screens, preserving desktop layouts.
- Extend the shared safe Markdown renderer with a language label, independent code-copy control and keyboard-scrollable long lines.
- Keep full-guide copying and command execution separate.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Prior browser evidence | `b1d6ae3` | passed | 320px Run facts left little width for values; guides offered whole-document copying only |
| Chromium | final working tree | passed | 14 preparation and 11 Run flows; real clipboard distinguishes code from whole guide, keyboard scrolling and 320px light/dark screenshots reviewed |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,084 tests (49 scripts + 1,634 Orbit + 401 Web), 54 conditional skips and production builds |
| Actual daemon / built Web | final working tree | passed | TextArena bundled guide: three code copies match source text and whole-guide copy remains exact; actual saved CPU Run uses stacked mobile and two-column desktop facts. No new Runs, Jobs or leases |
| Initial live harness | working tree | failed, corrected | LegalBench has one code block; changed the multi-block check to the inspected TextArena guide |
| Docker/GPU/model execution | working tree | not_run | Read-only UI changes use saved Run evidence; no execution changes |

## Next / open issues
Code is copied as displayed, including placeholders; users review it before running it.
