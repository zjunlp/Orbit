# Reuse historical warm commands in Web
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Make repeated candidate development easier by loading earlier commands and settings into the existing warm editor, with deliberate execution and recoverable drafts.

## Changes
- Load settled command history into a fresh request; preserve command arguments, label, timeout and workspace reset. Submission remains explicit and uses the existing warm API.
- Keep a one-level environment-scoped draft backup, including its retry identity; restore across refresh when browser storage is available and retire it after acceptance. Lock replacement during submission.
- Preserve short CLI timeouts and reject nonpositive/over-limit values. Quote literal braces in copied shell arguments to prevent Bash expansion.
- Extend browser coverage for history, restoration, retry and responsive layouts; update an obsolete candidate-link assertion to verify its complete provenance query.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Targeted draft / shell checks | working tree | passed | Six tests, including actual /bin/sh and Bash processes with literal braces, empty arguments, quotes, newlines and substitution text. |
| Format/types/boundaries | working tree | passed | pnpm check. |
| Initial Chromium regression | working tree | failed | Existing assertion expected the old bare evaluation URL; product already carries candidate provenance. Corrected to check each required parameter. |
| Initial history selection check | working tree | failed | Added an explicit accessible name to the new selector so its option text is not included in the control label. |
| Chromium workflows / responsive review | working tree | passed | Twelve workflow groups with explicit API fixtures; selection/load, refresh-safe restoration, retries, disabled controls, blocked storage and 320/390/900 px light/dark layouts. Screenshots reviewed. |
| Real Docker command reuse | working tree | passed | Actual production Web, HTTP API and cached Docker image in an isolated home; 1 CPU, 0.5 GB RAM, no GPU/network/model. Initial execution and two UI-submitted commands kept one container, exact literal arguments and a 0.02 min timeout; continue/reset workspace, separate outputs, fresh IDs, no-submit loading, refresh restoration, removal and lease release confirmed. |
| Full pnpm verify | working tree | passed | Exit 0: format/lint/types/boundaries, 1862 tests and production builds; 53 opt-in tests skipped. |
| Full benchmark / GPU execution | working tree | not_run | This Web workflow uses the existing warm API; no benchmark or GPU behavior changed. The bounded real check exercised Docker reuse directly. |

## Next / open issues
Continue reviewing self-created scenario and benchmark-order handoffs. This is local warm command editing; formal benchmark runs remain independent. Draft restoration keeps one prior draft and requires browser storage to survive navigation.
