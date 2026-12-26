# Reuse the file listing when switching evidence
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid requesting the same Run output listing on every selection in a group of evidence files.

## Changes
Keep the plain preview mounted for a Run. Reset the rendered file contents by path while using the existing listing keyed by Run and state.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Web checks | working tree | passed | 34 tests, type check, production build and Chromium report workspace passed. |
| Chromium with synthetic HTTP | before and after | passed | Five files needed one listing instead of five. With 120 ms of added listing latency, four switches took 953 to 199 ms on desktop and 904 to 226 ms at 320 px. |
| Navigation and retry | working tree | passed | Checked rapid switching, same paths on different Runs, read failures, trial changes, oversized files and video fallback. |

## Next / open issues
The browser checks used synthetic responses. Every selected file still loads its own contents.
