# Keep checkpoint continuation tied to its source Run
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Prevent two POSTs for the same pending continuation after switching Run tabs or leaving and returning. Preserve the user's current page and unsaved note when a delayed response arrives.

## Changes
The workbench Run store tracks each source ID until the request settles. Existing edits must be resolved before continuing. Success opens the new Run only from the original view. Otherwise the workbench identifies the new Run and reads its current state even during a stream outage. A lost response prompts the user to check Runs before retrying.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Web typecheck, Biome and Run store tests | working tree | passed | 26 unit tests, including independent sources and failure cleanup |
| Chromium with an isolated production build and Vite development server | working tree | passed | 14 checks each with synthetic HTTP and events. The delayed continuation previously sent two POSTs and redirected the list. It now sends one and keeps the list open. |

## Next / open issues
The pending guard lasts for one open workbench. Separate browser tabs and full reloads do not share it. No real checkpoint or worker was used.
