# Restore the original task selection from evaluation links
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep a reused task selection, source file or sample plan with its original environment across reloads and environment changes.

## Changes
Restore explicitly linked tasks before applying manual drafts. Keep a marked file with its own environment and preserve standalone task links when choosing an environment. Reset the task comparison baseline on each switch. Restore the original source file and plan on return.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Browser | before and after | passed | Real Chromium with synthetic HTTP. Checked reuse, bare task links, a 320-task link, switching and refreshing, imported files and request payloads. |
| Frozen selection | working tree | passed | Reopening a source link after removing its file reloaded the original gate partition. A different environment received neither the source plan nor its batch size. |

## Next / open issues
Confirmed discards return to the linked selection. Ordinary new forms can still remember the last environment.
