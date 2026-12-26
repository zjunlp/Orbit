# Distinguish unreadable logs from empty output
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep log status and filtering accurate when the data disk is unavailable or a search is invalid.

## Changes
Show counts only after a successful read. Mark retained output during a failed refresh. Expose invalid expressions on the search field and pause the matching-lines filter until the expression is valid.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial failure | before fix | failed | A failed first request showed zero lines, zero bytes and a live indicator. |
| Chromium with simulated HTTP and events | working tree | passed | 28 checks across log recovery, memory and remote records passed, plus layouts at 320, 390 and 1280 px. The recovery suite passed on repeat after one initial wait timeout. |

## Next / open issues
The browser checks used synthetic log data.
