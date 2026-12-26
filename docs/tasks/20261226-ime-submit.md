# Protect composition input from workbench shortcuts and form submission
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let a user confirm or dismiss an input method candidate without acting on a Run or registration.

## Changes
Ignore composition key events and the legacy 229 key code in workbench shortcuts. Suppress implicit form submission while composing. Use the readable configuration command when an older daemon has no storage report.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic API data | working tree | passed | Runs, registration, system checks and Run notes passed, including composition input and normal keyboard submission. |
| Run selection reload | first run | failed | One Vite module load failed. The same test passed on rerun without increasing its timeout. |

## Next / open issues
Chromium composition is emulated. Physical input methods were not exercised.
