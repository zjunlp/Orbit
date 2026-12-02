# Bundled benchmark preparation guides
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Make setup instructions available with the installed Orbit version and keep preparation drafts usable while reading.

## Changes
- Bundle all declared guides and expose a bounded, known-family read through the existing preparation API/client/CLI.
- Add on-demand Web reading, independent retry, Markdown copying, online source links and a keyboard-scrollable reading region.
- Replace TextArena/EFE development-record links with user-facing setup and validation guidance.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Focused checks | working tree | passed | 34 preparation/API/CLI/Markdown tests; all 63 known guides match their source files and reads leave Runs/registrations unchanged; unknown/path-like families refused |
| Intermediate type/lint checks | working tree | failed, corrected | Capture loaded guide data before a callback; use a semantic, labelled scroll region with documented keyboard focus |
| Chromium and screenshot review | working tree | passed | 14 explicit API-fixture preparation flows; lazy guide loading, independent retry, mismatched/late replies, preserved inputs, safe source links, no automatic images and 320px light/dark presentation |
| Built Web with actual daemon | working tree | passed | Reads the real bundled LegalBench guide without a Run; one manual-only preparation remains needs_input without downloads/registration/evaluation, with confirmed cleanup, released lease and empty active ledger |
| Installed package | working tree | passed | Real temporary installation outside checkout; all 63 guide API replies match packaged/source files; Markdown/JSON CLI, exports, daemon/Web/assets/licenses and 20 doctor checks pass |
| `pnpm verify` | working tree | passed | Format/lint, types, boundaries, 2,040 tests (49 scripts + 1,593 Orbit + 398 Web), 54 conditional skips and production builds |
| New native benchmark/GPU/model calibration | working tree | not_run | Documentation access and preparation UI changes; these checks do not validate benchmark execution or native equivalence |

## Next / open issues
Linked sources still require network access and may differ from the installed version. Reading or registering a setup does not establish benchmark calibration.
Continue improving benchmark discovery, local setup feedback and other Orbit workflows.
