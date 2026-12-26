# Parse selected task IDs once during browser import
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce the delay between choosing an imported task file and seeing the selection summary.

## Changes
Return the parsed IDs alongside the submission input. Give those IDs to the existing picker state without modifying the persisted draft or request.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium | before and after | passed | Synthetic HTTP, 100,000 IDs. Median click to visible summary across 11 imports dropped from 182.6 to 124.0 ms. |
| Compatibility | working tree | passed | Ten comparisons included frozen and plain files, BOM, CRLF, Unicode, bad manifests and reloaded drafts. 47 tests, types, Web build and the task file browser suite passed. |

## Next / open issues
Restoring saved files and checking an edited selection still use the stored contents.
