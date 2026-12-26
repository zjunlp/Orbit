# Recheck inconsistent workbench disk reports together
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Explain conflicting results after independent storage and system checks.

## Changes
Offer a joint recheck when a disk has opposite results in two reports. Keep the storage-only refresh independent. Show a readable path when directory access fails despite available capacity.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | working tree | passed | 15 system checks, 10 browser storage checks and the log recovery suite passed with synthetic HTTP responses. |
| Diagnostic replay | working tree | passed | 28 layouts at 320 and 1280 px. Six keyboard rechecks each sent one storage and one doctor request. Capacity and host tools were simulated. |

## Next / open issues
The two requests run independently. A changing disk may produce different results again.
