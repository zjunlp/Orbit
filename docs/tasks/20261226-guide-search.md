# Keep bilingual guide search and language switching in context
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Help readers find a command and keep their place when they switch language.

## Changes
Include localized guide text in search and anchor a language change to the visible content. Keep footer destinations reachable below the sticky header on short screens.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium before changes | before fix | failed | 18 of 60 search cases failed and 32 of 56 language changes hid the active command. |
| Chromium after changes | working tree | passed | All search and language checks passed, along with 180 heading transitions and 12 footer checks. |
| Public site suite | working tree | passed | Both languages, script blocking and responsive layouts including a 320 px viewport. |

## Next / open issues
Checks used the local static site and emulated viewports. No public deployment.
