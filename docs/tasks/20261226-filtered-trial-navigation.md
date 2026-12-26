# Return to the filtered Trial list from a Run
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Follow a solve or verification Run and continue reviewing the same subset of Trials.

## Changes
Carry review filters when opening current Runs, including earlier verification attempts. Reuse the Run's job and Trial association when building return links. Keep ordinary unfiltered URLs short and preserve the bound context of shared solves and report revisions.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Browser | before and after | passed | Real Chromium with 124 synthetic Trials. A round trip preserved position 51 of 55 and page two. Next chose the following unsolved Trial. Request count stayed at 14. |
| Navigation | working tree | passed | Current and pinned reports, a shared solve, new tabs, earlier scoring, trajectory links, mismatched URL parameters, keyboard navigation and a 320 px viewport. |

## Next / open issues
A direct Run URL without filters still opens its ordinary Trial context.
